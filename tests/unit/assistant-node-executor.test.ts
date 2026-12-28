import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  NodeRequestV2,
} from "../../packages/contract/src/v2-types.ts";
import type {
  AssistantService,
  AssistantStreamEvent,
} from "../../packages/copilot/src/assistant-service.ts";
import { AssistantNodeExecutor } from "../../apps/daemon/src/assistant-node-executor.ts";

function makeNode(threadId: string): CompiledNodePlan {
  return {
    uid: "ai_assistant",
    primitive: "worker",
    config: {
      label: "AI 助手",
      authority: { role: "assistant", threadId },
    },
  } as unknown as CompiledNodePlan;
}

function makeProxyNode(mode: "listener" | "controller", threadId: string): CompiledNodePlan {
  return {
    uid: `ai_${mode}`,
    primitive: "worker",
    config: {
      label: mode === "listener" ? "AI 监听器" : "AI 控制器",
      assistantProxy: { mode, threadId },
    },
  } as unknown as CompiledNodePlan;
}

function makeCtx(): ExecutorCreateContextV2 {
  return {
    graphId: "g-governance",
    workspaceDir: "C:/tmp/ws",
    runId: "run-1",
    branchId: "main",
  } as ExecutorCreateContextV2;
}

function makeReq(input: string, hooks?: NodeRequestV2["hooks"]): NodeRequestV2 {
  return {
    input,
    entry: 1,
    blackboardSlice: {},
    cwd: "C:/tmp/ws",
    hooks,
  } as NodeRequestV2;
}

test("AI 助手节点无上游输入时只返回会话投影提示，不污染绑定会话", async () => {
  let calls = 0;
  const service = {
    getThread: () => ({ threadId: "th-1" }),
    sendMessage: async () => {
      calls += 1;
      return { turnId: "turn-1", threadId: "th-1" };
    },
  } as unknown as AssistantService;
  const executor = new AssistantNodeExecutor(makeNode("th-1"), makeCtx(), service);
  const result = await executor.execute(makeReq(""));
  assert.equal(calls, 0, "空输入不得向用户会话发送消息");
  assert.match(result.content, /会话投影/);
  assert.match(result.content, /th-1/);
  assert.equal(result.error, undefined);
});

test("AI 助手节点把非空输入代理到绑定会话并流式透传回复", async () => {
  let sent: {
    graphId?: string;
    threadId?: string;
    content?: string;
    tier?: string;
    governance?: string;
    directWrites?: string;
  } = {};
  const service = {
    getThread: () => ({ threadId: "th-1" }),
    sendMessage: async (
      graphId: string,
      threadId: string,
      content: string,
      opts: {
        permissionTier?: string;
        governance?: string;
        directWrites?: string;
        onEvent?: (ev: AssistantStreamEvent) => void;
      },
    ) => {
      sent = {
        graphId,
        threadId,
        content,
        tier: opts.permissionTier,
        governance: opts.governance,
        directWrites: opts.directWrites,
      };
      opts.onEvent?.({ type: "assistant_text_delta", threadId, turnId: "turn-1", delta: "代理回复" });
      return {
        turnId: "turn-1",
        threadId,
        message: { id: "m-1", role: "assistant", content: "代理回复", createdAt: 1 },
      };
    },
  } as unknown as AssistantService;
  const chunks: string[] = [];
  const executor = new AssistantNodeExecutor(makeNode("th-1"), makeCtx(), service);
  const result = await executor.execute(
    makeReq("请汇总本轮", {
      onStreamDelta: (payload) => chunks.push(payload.delta),
    }),
  );
  assert.equal(sent.graphId, "g-governance");
  assert.equal(sent.threadId, "th-1");
  assert.equal(sent.content, "请汇总本轮");
  assert.equal(sent.tier, "copilot", "助手节点必须走副驾驶权限档位");
  assert.equal(sent.directWrites, "deny", "非代理助手节点必须恒 deny 直接写图/执行工具");
  assert.match(sent.governance ?? "", /AI 助手节点/);
  assert.match(sent.governance ?? "", /不能成为芯片成员/);
  assert.deepEqual(chunks, ["代理回复"]);
  assert.equal(result.content, "代理回复");
});

test("AI 助手节点治理绑定失败时 fail-closed，明确返回 governance_bind_failed 且不发送消息", async () => {
  for (const failure of [
    async () => false,
    async () => {
      throw new Error("host factory unavailable");
    },
  ]) {
    let sent = 0;
    const service = {
      getThread: () => ({ threadId: "th-bind" }),
      ensureGovernance: failure,
      sendMessage: async () => {
        sent += 1;
        return { turnId: "t", threadId: "th-bind" };
      },
    } as unknown as AssistantService;
    const executor = new AssistantNodeExecutor(makeNode("th-bind"), makeCtx(), service);
    const result = await executor.execute(makeReq("hello"));
    assert.equal(result.content, "");
    assert.match(result.error ?? "", /governance_bind_failed/);
    assert.match(result.error ?? "", /fail-closed/);
    assert.equal(sent, 0, "绑定失败不得退回旧写工具发送消息");
  }
});

test("AI 助手节点未绑定或线程不存在时 fail-loud", async () => {
  const unbound = new AssistantNodeExecutor(
    makeNode(""),
    makeCtx(),
    { getThread: () => undefined } as unknown as AssistantService,
  );
  const unboundResult = await unbound.execute(makeReq("hello"));
  assert.match(unboundResult.error ?? "", /assistant_thread_unbound/);

  const missing = new AssistantNodeExecutor(
    makeNode("th-missing"),
    makeCtx(),
    { getThread: () => undefined } as unknown as AssistantService,
  );
  const missingResult = await missing.execute(makeReq("hello"));
  assert.match(missingResult.error ?? "", /assistant_thread_not_found/);
});

test("AI 助手节点代理失败时返回可诊断错误而不是伪造成功", async () => {
  const service = {
    getThread: () => ({ threadId: "th-1" }),
    sendMessage: async () => {
      throw new Error("MODEL_NOT_CONFIGURED");
    },
  } as unknown as AssistantService;
  const executor = new AssistantNodeExecutor(makeNode("th-1"), makeCtx(), service);
  const result = await executor.execute(makeReq("hello"));
  assert.equal(result.content, "");
  assert.match(result.error ?? "", /assistant_turn_failed/);
  assert.match(result.error ?? "", /MODEL_NOT_CONFIGURED/);
});

test("监听器/控制器在芯片内代理 AI 助手会话，并带上代理语义前缀", async () => {
  for (const mode of ["listener", "controller"] as const) {
    let sent = "";
    let governance = "";
    const service = {
      getThread: () => ({ threadId: "th-chip" }),
      sendMessage: async (
        _graphId: string,
        _threadId: string,
        content: string,
        opts: { governance?: string },
      ) => {
        sent = content;
        governance = opts.governance ?? "";
        return {
          turnId: "turn-1",
          threadId: "th-chip",
          message: { id: "m-1", role: "assistant", content: `${mode}-reply`, createdAt: 1 },
        };
      },
    } as unknown as AssistantService;
    const executor = new AssistantNodeExecutor(makeProxyNode(mode, "th-chip"), makeCtx(), service);
    const result = await executor.execute(makeReq("芯片事件"));
    assert.equal(result.content, `${mode}-reply`);
    assert.match(sent, mode === "listener" ? /芯片监听器事件/ : /芯片控制器请求/);
    assert.match(sent, /芯片事件/);
    assert.match(governance, mode === "listener" ? /监听器代理/ : /控制器代理/);
    assert.match(governance, /不能成为芯片成员/);
  }
});

test("代理节点未绑定 thread 时 fail-loud", async () => {
  const executor = new AssistantNodeExecutor(
    makeProxyNode("listener", ""),
    makeCtx(),
    { getThread: () => undefined } as unknown as AssistantService,
  );
  const result = await executor.execute(makeReq("芯片事件"));
  assert.match(result.error ?? "", /assistant_thread_unbound/);
});

test("芯片内代理节点按 threadId 回退解析根图会话，而不是直接 not_found", async () => {
  let sentGraphId = "";
  const service = {
    getThread: (graphId: string, threadId: string) =>
      graphId === "g-root" && threadId === "th-root" ? { threadId, graphId } : undefined,
    resolveThreadGraphId: (threadId: string, preferredGraphId?: string) =>
      threadId === "th-root" && preferredGraphId === "chip_inline" ? "g-root" : undefined,
    sendMessage: async (graphId: string, threadId: string) => {
      sentGraphId = graphId;
      return {
        turnId: "turn-root",
        threadId,
        message: { id: "m-root", role: "assistant", content: "root-reply", createdAt: 1 },
      };
    },
  } as unknown as AssistantService;
  const ctx = { ...makeCtx(), graphId: "chip_inline" } as ExecutorCreateContextV2;
  const executor = new AssistantNodeExecutor(makeProxyNode("controller", "th-root"), ctx, service);
  const result = await executor.execute(makeReq("芯片控制请求"));
  assert.equal(result.error, undefined);
  assert.equal(result.content, "root-reply");
  assert.equal(sentGraphId, "g-root", "代理必须用根图 id 发送，才能命中侧边栏 thread");
});