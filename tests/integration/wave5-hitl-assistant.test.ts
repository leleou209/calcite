/**
 * Wave 5 Track A：ask_human & gate_waiting 全链路 + builtin:assistant-spec 活化 + assistant_to_delivery 模板。
 *
 * 覆盖：
 *  ① ask_human 白名单挂载（readonly / none 均不退滤）；
 *  ② 含 builtin:assistant-spec 的图真实挂起（不再「自动应答」），持久化 gate_waiting；
 *  ③ supervise.answer_gate 唤醒后回传人类答案并继续 submit_spec 至 completed + gate_answered；
 *  ④ builtin:gate-approve 同样发射 gate_waiting / gate_answered；
 *  ⑤ assistant_to_delivery 模板 6 节点 + REJECT 回流 + delivery.md。
 *
 * —— 小P-A（Wave 5 Track A）
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorFactoryV2,
  NodeConfig,
  NodeHooksV2,
  NodeRequestV2,
} from "@calcite/contract";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";
import {
  DefaultExecutorFactoryV2,
  PiNodeExecutorV2,
  resolveToolWhitelist,
  type PiSessionCreateArgs,
  type PiSessionFactory,
  type PiSessionLike,
} from "@calcite/node-agent";

const TOKEN = "wave5-track-a";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function startDaemon(opts: {
  workspace: string;
  agentDir: string;
  executorFactory?: ExecutorFactoryV2;
}): Promise<CalciteDaemon> {
  return createCalciteDaemon({
    workspaceDir: opts.workspace,
    agentDir: opts.agentDir,
    token: TOKEN,
    port: 0,
    ...(opts.executorFactory ? { executorFactory: opts.executorFactory } : {}),
    version: "wave5-track-a",
  });
}

async function waitRun(base: string, runId: string, timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    if (body.result && ["completed", "failed", "blocked", "cancelled"].includes(body.result.status)) {
      return body.result;
    }
    if (Date.now() > deadline) throw new Error(`run 超时：${JSON.stringify(body).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function waitPending(base: string, timeoutMs = 10000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "supervise.pending", {});
    if (body.result && body.result.length >= 1) return body.result[0];
    if (Date.now() > deadline) throw new Error(`闸门未挂起：${JSON.stringify(body).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function makeGraph(
  base: string,
  graphId: string,
  ops: unknown[],
): Promise<void> {
  const created = await rpc(base, "workspace.create_graph", { graphId, name: graphId });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const applied = await rpc(base, "graph.apply", {
    graphId,
    baseVersion: 1,
    idempotencyKey: `${graphId}-init`,
    ops,
  });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
}

// ── 测试用 PiSession ──────────────────────────────────────────

function idleSession(): PiSessionLike {
  return {
    subscribe: () => () => {},
    prompt: async () => {},
    sendUserMessage: async () => {},
    abort: async () => {},
    dispose: () => {},
    getLastAssistantText: () => "ok",
    getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
  };
}

const BASE_CONFIG: NodeConfig = {
  label: "n",
  persona: "P",
  toolMode: "readonly",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

function plan(primitive: CompiledNodePlan["primitive"], configPatch: Partial<NodeConfig> = {}): CompiledNodePlan {
  return {
    uid: "n1",
    primitive,
    execMode: "active",
    config: { ...BASE_CONFIG, ...configPatch },
    configHash: "h",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

function req(node: CompiledNodePlan, patch: Partial<NodeRequestV2> = {}): NodeRequestV2 {
  return {
    node,
    input: "hello",
    entry: 1,
    blackboardSlice: {},
    cwd: process.cwd(),
    ...patch,
  };
}

interface LooseTool {
  name: string;
  execute: (id: string, params: unknown) => Promise<unknown>;
}

interface AssistantCapture {
  args?: PiSessionCreateArgs;
  asked?: { content: Array<{ type: string; text?: string }> };
}

/** 模拟需求助手：先 ask_human（带 options/contextSummary），人类应答后 submit_spec。 */
function assistantSessionFactory(capture: AssistantCapture): PiSessionFactory {
  return async (args) => {
    capture.args = args;
    return {
      subscribe: () => () => {},
      prompt: async () => {
        const ask = args.customTools.find((tool) => tool.name === "ask_human") as
          | LooseTool
          | undefined;
        if (ask) {
          capture.asked = (await ask.execute("call-ask", {
            question: "请确认技术选型？",
            options: ["TypeScript", "JavaScript"],
            contextSummary: "工作区现状已扫描",
          })) as AssistantCapture["asked"];
        }
        const spec = args.customTools.find((tool) => tool.name === "submit_spec") as
          | LooseTool
          | undefined;
        if (spec) {
          await spec.execute("call-spec", {
            name: "Wave5 演示",
            language: "TypeScript",
            description: "演示需求助手",
            features: ["ask_human", "submit_spec"],
            acceptance: ["需求规格已提交"],
          });
        }
      },
      sendUserMessage: async () => {},
      abort: async () => {},
      dispose: () => {},
      getLastAssistantText: () => "done",
      getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    };
  };
}

// ── ① ask_human 白名单与挂载 ──────────────────────────────────

test("W5-1：ask_human 按白名单挂载且 readonly / none 模式均不退滤", async (t) => {
  const ws = tmp("calcite-w5a-mount-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  // 白名单：readonly 与 none 都必须保留 ask_human。
  const readonlyTools = resolveToolWhitelist(
    { toolMode: "readonly", tools: ["read", "ask_human"] },
    ["ask_human"],
  );
  assert.ok(readonlyTools.includes("ask_human"), "readonly 不得过滤 ask_human");
  const noneTools = resolveToolWhitelist({ toolMode: "none", tools: ["ask_human"] }, ["ask_human"]);
  assert.ok(noneTools.includes("ask_human"), "none 不得过滤 ask_human");

  // 挂载：PiNodeExecutorV2 在 config.tools 含 ask_human 且 hooks.askHuman 存在时挂上自定义工具。
  let created: PiSessionCreateArgs | undefined;
  const node = plan("worker", { toolMode: "readonly", tools: ["read", "ask_human"] });
  const hooks: NodeHooksV2 = {
    askHuman: async (nodeId, text) => `${nodeId}:${text}`,
  };
  const ex = new PiNodeExecutorV2({
    node,
    ctx: { workspaceDir: ws, graphId: "g", runId: "r", branchId: "main" },
    hooks,
    sessionFactory: async (args) => {
      created = args;
      return idleSession();
    },
  });
  const res = await ex.execute(req(node, { cwd: ws }));
  assert.equal(res.error, undefined);
  const names = (created?.customTools ?? []).map((tool) => tool.name);
  assert.ok(names.includes("ask_human"), "customTools 应挂载 ask_human");
  assert.ok(created?.tools.includes("ask_human"), "ask_human 必须并入工具白名单");
  ex.dispose();
});

// ── ② 真实挂起 + 持久化 gate_waiting ─────────────────────────

test("W5-1：builtin:assistant-spec 调用 ask_human 真实挂起并持久化 gate_waiting", async (t) => {
  const ws = tmp("calcite-w5a-hitl-");
  const agentDir = tmp("calcite-w5a-agent-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const capture: AssistantCapture = {};
  const factory = new DefaultExecutorFactoryV2({ sessionFactory: assistantSessionFactory(capture) });
  const daemon = await startDaemon({ workspace: ws, agentDir, executorFactory: factory });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "gh", [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "assistant", prefabId: "builtin:assistant-spec" },
      { op: "instantiate_prefab", uid: "sink", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "assistant", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "assistant", to: "sink", kind: "required", enabled: true } },
    ]);

    const started = await rpc(base, "run.start", {
      graphId: "gh",
      branchId: "main",
      goal: { text: "做一个演示", source: "user_supplied" },
    });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId;

    const pending = await waitPending(base);
    assert.equal(pending.nodeUid, "assistant", "挂起的应是需求助手节点");
    assert.ok(Array.isArray(pending.options), "pending 闸门应携带 options");
    assert.deepEqual(pending.options, ["TypeScript", "JavaScript"]);
    assert.equal(pending.allowEditPayload, true, "ask_human 闸门应允许编辑负载");
    assert.match(pending.prompt, /技术选型/);
    assert.equal(pending.currentPayload, "工作区现状已扫描", "contextSummary 应作为 currentPayload 透传");

    // 持久化事件：run.events 必须含 gate_waiting（绝非内存假象）。
    const events = await rpc(base, "run.events", { runId, afterSeq: 0 });
    assert.equal(events.status, 200, JSON.stringify(events.body));
    const waiting = events.body.result.find(
      (ev: any) => ev.type === "gate_waiting" && ev.data?.gateId === pending.id,
    );
    assert.ok(waiting, "run.events 应包含持久化 gate_waiting");
    assert.equal(waiting.data.kind, "question");
    assert.equal(waiting.nodeId, "assistant");

    // 运行状态同步为 waiting。
    const view = await rpc(base, "run.view", { runId });
    assert.equal(view.body.result.status, "waiting");

    // 清理：应答后取消，避免悬挂。
    await rpc(base, "supervise.answer_gate", { gateId: pending.id, action: "approve", chosenOption: "TypeScript" });
    await (daemon.controller as any).cancel(runId).catch(() => {});
  } finally {
    await daemon.close("test");
  }
});

// ── ③ gate_answered + 答案回传 + submit_spec 完成 ─────────────

test("W5-1：answer_gate 发射 gate_answered，人类答案回传并继续 submit_spec 至 completed", async (t) => {
  const ws = tmp("calcite-w5a-answer-");
  const agentDir = tmp("calcite-w5a-agent-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const capture: AssistantCapture = {};
  const factory = new DefaultExecutorFactoryV2({ sessionFactory: assistantSessionFactory(capture) });
  const daemon = await startDaemon({ workspace: ws, agentDir, executorFactory: factory });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "ga", [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "assistant", prefabId: "builtin:assistant-spec" },
      { op: "instantiate_prefab", uid: "sink", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "assistant", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "assistant", to: "sink", kind: "required", enabled: true } },
    ]);

    const started = await rpc(base, "run.start", { graphId: "ga", branchId: "main" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId;

    const pending = await waitPending(base);
    const answered = await rpc(base, "supervise.answer_gate", {
      gateId: pending.id,
      action: "approve",
      chosenOption: "TypeScript",
    });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));
    assert.equal(answered.body.result.status, "answered");

    // 人类答案原样回传给 ask_human 工具。
    assert.match(capture.asked?.content?.[0]?.text ?? "", /TypeScript/);

    const view = await waitRun(base, runId);
    assert.equal(view.status, "completed", "应答后应继续 submit_spec 直至完成");
    const assistantNode = view.nodes.find((n: any) => n.nodeUid === "assistant");
    assert.equal(assistantNode?.status, "complete");

    const events = await rpc(base, "run.events", { runId, afterSeq: 0 });
    const answeredEv = events.body.result.find(
      (ev: any) => ev.type === "gate_answered" && ev.data?.gateId === pending.id,
    );
    assert.ok(answeredEv, "run.events 应包含持久化 gate_answered");
    assert.equal(answeredEv.data.action, "approve");
    assert.equal(answeredEv.data.chosenOption, "TypeScript");
    assert.equal(answeredEv.nodeId, "assistant");
  } finally {
    await daemon.close("test");
  }
});

// ── ④ builtin:gate-approve 同样发射 gate_waiting / gate_answered ──

test("W5-1：builtin:gate-approve 发射 gate_waiting / gate_answered 并续跑完成", async (t) => {
  const ws = tmp("calcite-w5a-gate-");
  const agentDir = tmp("calcite-w5a-agent-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const factory = new DefaultExecutorFactoryV2({
    sessionFactory: assistantSessionFactory({}),
  });
  const daemon = await startDaemon({ workspace: ws, agentDir, executorFactory: factory });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await makeGraph(base, "gg", [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "gate", prefabId: "builtin:gate-approve" },
      { op: "instantiate_prefab", uid: "sink", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "gate", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "gate", to: "sink", kind: "required", enabled: true } },
    ]);

    const started = await rpc(base, "run.start", { graphId: "gg", branchId: "main" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const runId = started.body.result.runId;

    const pending = await waitPending(base);
    assert.equal(pending.nodeUid, "gate");
    const events = await rpc(base, "run.events", { runId, afterSeq: 0 });
    const waiting = events.body.result.find(
      (ev: any) => ev.type === "gate_waiting" && ev.data?.gateId === pending.id,
    );
    assert.ok(waiting, "askGate 应发射 gate_waiting");
    assert.equal(waiting.data.kind, "gate");

    const answered = await rpc(base, "supervise.answer_gate", { gateId: pending.id, action: "approve" });
    assert.equal(answered.status, 200, JSON.stringify(answered.body));

    const view = await waitRun(base, runId);
    assert.equal(view.status, "completed");

    const events2 = await rpc(base, "run.events", { runId, afterSeq: 0 });
    const answeredEv = events2.body.result.find(
      (ev: any) => ev.type === "gate_answered" && ev.data?.gateId === pending.id,
    );
    assert.ok(answeredEv, "askGate 应发射 gate_answered");
    assert.equal(answeredEv.data.action, "approve");
  } finally {
    await daemon.close("test");
  }
});

// ── ⑤ assistant_to_delivery 模板 ─────────────────────────────

test("W5-1：assistant_to_delivery 模板生成 6 节点 + REJECT 回流 + delivery.md", async (t) => {
  const ws = tmp("calcite-w5a-tpl-");
  const agentDir = tmp("calcite-w5a-agent-");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  });

  const daemon = await startDaemon({ workspace: ws, agentDir });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const created = await rpc(base, "workspace.create_graph", {
      graphId: "gdel",
      name: "需求到交付",
      template: "assistant_to_delivery",
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));

    const loaded = await rpc(base, "graph.load", { graphId: "gdel" });
    const topology = loaded.body.result;
    assert.equal(Object.keys(topology.nodes).length, 6, "应有 6 个节点");
    const expected = [
      "n_source",
      "n_assistant",
      "n_planner",
      "n_engineer",
      "n_inspector",
      "n_sink",
    ];
    for (const uid of expected) assert.ok(topology.nodes[uid], `缺少节点 ${uid}`);
    assert.equal(topology.nodes.n_assistant.prefabId, "builtin:assistant-spec");
    assert.equal(topology.nodes.n_sink.overrides.sink.outputPath, "artifacts/delivery.md");

    const edges = Object.values(topology.edges) as any[];
    assert.ok(edges.some((e) => e.kind === "reject" && e.from === "n_inspector" && e.to === "n_engineer"), "应有 REJECT 回流边");
    assert.ok(edges.some((e) => e.from === "n_source" && e.to === "n_assistant"));
    assert.ok(edges.some((e) => e.from === "n_inspector" && e.to === "n_sink"));

    const layout = await rpc(base, "graph.load_layout", { graphId: "gdel" });
    assert.equal(Object.keys(layout.body.result.nodes).length, 6, "布局应覆盖 6 节点");
    // 非重叠：任意两节点矩形不相交。
    const rects = Object.values(layout.body.result.nodes) as any[];
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!;
        const b = rects[j]!;
        const overlap =
          a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        assert.equal(overlap, false, `布局节点 ${i} 与 ${j} 重叠`);
      }
    }

    // 既有模板零退化。
    const dev = await rpc(base, "workspace.create_graph", {
      graphId: "gdev",
      name: "多循环",
      template: "multi_loop_dev",
    });
    assert.equal(dev.status, 200, JSON.stringify(dev.body));
    const par = await rpc(base, "workspace.create_graph", {
      graphId: "gpar",
      name: "并行评审",
      template: "parallel_review",
    });
    assert.equal(par.status, 200, JSON.stringify(par.body));
  } finally {
    await daemon.close("test");
  }
});
