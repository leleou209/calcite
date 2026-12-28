/** 回归测试：助手工具事件扁平映射 + 工作区 .calcite 可浏览。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { AssistantService, type CopilotSession, type CreateCopilotSessionDeps, type SessionRunner } from "@calcite/copilot";
import { MountRegistry } from "@calcite/daemon";

/** 伪会话：run 时按 Pi 1.7 扁平结构发工具事件。 */
class FlatToolEventRunner implements SessionRunner {
  async createSession(_deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
    let listener: ((ev: unknown) => void) | undefined;
    return {
      async run() {
        listener?.({ type: "tool_execution_start", toolCallId: "call-1", toolName: "list_workspace_graphs", args: {} });
        listener?.({
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "list_workspace_graphs",
          result: { content: [{ type: "text", text: "[]" }], details: {} },
          isError: false,
          durationMs: 3,
        });
      },
      getActiveToolNames: () => ["list_workspace_graphs"],
      getLastAssistantText: () => "完成",
      subscribe(l: (ev: unknown) => void) {
        listener = l;
        return () => {
          listener = undefined;
        };
      },
      async dispose() {},
    };
  }
}

test("回归：AssistantService 正确映射 Pi 扁平工具事件（toolCalls + tool_start/end）", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w7fix-"));
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      runner: new FlatToolEventRunner(),
      inspect: {
        listRuns: () => [],
        runView: () => ({}),
        runTools: () => [],
        listEntries: () => [],
        readBlackboard: () => ({}),
        listConfiguredModels: () => [],
        listWorkspaceGraphs: () => [{ graphId: "g", name: "主图" }],
      },
    });
    const thread = svc.createThread("g");
    const events: Array<Record<string, unknown>> = [];
    const result = await svc.sendMessage("g", thread.threadId, "列出图包", {
      onEvent: (ev) => events.push(ev as Record<string, unknown>),
    });
    const toolCalls = result.message?.toolCalls ?? [];
    assert.equal(toolCalls.length, 1, "toolCalls 必须记录 1 次调用");
    assert.equal(toolCalls[0]?.tool, "list_workspace_graphs");
    assert.equal(toolCalls[0]?.id, "call-1");
    assert.equal(toolCalls[0]?.isError, false);
    assert.ok(events.some((e) => e.type === "assistant_tool_start" && e.tool === "list_workspace_graphs"));
    assert.ok(events.some((e) => e.type === "assistant_tool_end" && e.callId === "call-1"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

/** 伪会话：先发部分流式输出，再抛错（模拟超时/断会话）。 */
class TimeoutRunner implements SessionRunner {
  async createSession(_deps: CreateCopilotSessionDeps): Promise<CopilotSession> {
    let listener: ((ev: unknown) => void) | undefined;
    return {
      async run() {
        listener?.({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "正在分析" } });
        listener?.({ type: "tool_execution_start", toolCallId: "c1", toolName: "list_runs", args: {} });
        listener?.({ type: "tool_execution_end", toolCallId: "c1", toolName: "list_runs", result: {}, isError: false });
        listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "部分回答" } });
        throw new Error("Copilot 调用超时（45000ms）");
      },
      getActiveToolNames: () => ["list_runs"],
      getLastAssistantText: () => "部分回答",
      subscribe(l: (ev: unknown) => void) {
        listener = l;
        return () => { listener = undefined; };
      },
      async dispose() {},
    };
  }
}

test("回归：超时/断会话截留部分输出（落盘 + 真实错误事件）", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w7fix-timeout-"));
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      runner: new TimeoutRunner(),
      inspect: {
        listRuns: () => [], runView: () => ({}), runTools: () => [], listEntries: () => [], readBlackboard: () => ({}), listConfiguredModels: () => [],
      },
    });
    const thread = svc.createThread("g");
    const events: Array<Record<string, unknown>> = [];
    const result = await svc.sendMessage("g", thread.threadId, "长任务", {
      onEvent: (ev) => events.push(ev as Record<string, unknown>),
    });
    // 返回体带截留消息
    const msg = result.message;
    assert.ok(msg, "出错轮次也应返回截留消息");
    assert.equal(msg.content, "部分回答");
    // parts 按时间顺序：思考 → 工具 → 文本（工具不再堆到底部）
    assert.ok(msg.parts && msg.parts.length >= 3, "应有按序 parts");
    assert.equal(msg.parts[0]?.type, "thinking");
    assert.equal(msg.parts[0]?.type === "thinking" ? msg.parts[0].text : "", "正在分析");
    assert.equal(msg.parts[1]?.type, "tool");
    assert.equal(msg.parts[1]?.type === "tool" ? msg.parts[1].tool : "", "list_runs");
    assert.equal(msg.parts[2]?.type, "text");
    assert.equal(msg.toolCalls?.length, 1);
    assert.equal(msg.error, "Copilot 调用超时（45000ms）");
    // 事件：先 turn_done（落列表）再 turn_error（真实原因）
    const done = events.find((e) => e.type === "assistant_turn_done");
    const err = events.find((e) => e.type === "assistant_turn_error");
    assert.ok(done && (done.message as { error?: string }).error);
    assert.equal(err && err.message, "Copilot 调用超时（45000ms）");
    // 已落盘：重进会话仍能看到部分输出
    const reloaded = svc.getThread("g", thread.threadId);
    const last = reloaded?.messages[reloaded.messages.length - 1];
    assert.equal(last?.content, "部分回答");
    assert.equal(last?.error, "Copilot 调用超时（45000ms）");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("回归：MountRegistry.tree includeCalcite 放行 .calcite，默认仍跳过", () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w7fix-tree-"));
  try {
    mkdirSync(join(ws, ".calcite", "graphs", "g"), { recursive: true });
    writeFileSync(join(ws, ".calcite", "graphs", "g", "graph.json"), "{}");
    const registry = new MountRegistry(ws);

    const skipped = registry.tree({ alias: "workspace", depth: 3 });
    assert.ok(!skipped.entries.some((e) => e.name === ".calcite"), "默认必须跳过 .calcite");

    const included = registry.tree({ alias: "workspace", depth: 3, includeCalcite: true });
    assert.ok(included.entries.some((e) => e.name === ".calcite"), "includeCalcite 应放行 .calcite");
    const deep = registry.tree({ alias: "workspace", depth: 4, includeCalcite: true });
    assert.ok(
      deep.entries.some((e) => e.relativePath === ".calcite/graphs/g/graph.json"),
      "depth 4 + includeCalcite 应能看到图定义文件",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
