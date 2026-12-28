/** Wave 5 · W5-2 多轮持久化流式 AssistantService 集成测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CopilotProposal, GraphTopologyDef } from "@calcite/contract";
import { ResourceNotFoundError } from "@calcite/contract";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  ASSISTANT_TOOL_NAMES,
  assertAssistantToolAllowlist,
  AssistantService,
  buildAssistantTools,
  type AssistantServiceOptions,
  type AssistantStreamEvent,
} from "@calcite/copilot";
import type { SessionRunner } from "@calcite/copilot";
import { createCalciteDaemon, DaemonEventHub, CalciteDaemonServer } from "@calcite/daemon";
import { createRpcRouterV2 } from "@calcite/rpc";
import http from "node:http";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function topo(id: string, version = 1): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n_source: {
        uid: "n_source",
        primitive: "source",
        overrides: { label: "src", source: { active: true, supply: "infinite" } },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {},
  };
}

interface ScriptStep {
  kind: "text" | "proposal" | "clarification";
  text?: string;
  ops?: unknown[];
  question?: string;
  options?: string[];
}

class FakeSession {
  private listeners = new Set<(event: unknown) => void>();
  private text = "";
  private readonly tools: Array<{ name: string; execute: (...args: any[]) => Promise<unknown> }>;
  private readonly script: ScriptStep[];
  constructor(tools: Array<{ name: string; execute: (...args: any[]) => Promise<unknown> }>, script: ScriptStep[]) {
    this.tools = tools;
    this.script = script;
  }
  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  getActiveToolNames(): string[] {
    return [...ASSISTANT_TOOL_NAMES];
  }
  getLastAssistantText(): string {
    return this.text;
  }
  async run(_input: string): Promise<void> {
    for (const step of this.script) {
      if (step.kind === "text" && step.text) {
        this.text += step.text;
        for (const l of this.listeners) {
          l({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: step.text } });
        }
      } else if (step.kind === "proposal") {
        const tool = this.tools.find((t) => t.name === "submit_proposal");
        assert.ok(tool, "缺少 submit_proposal 工具");
        await tool.execute("call-prop", { summary: "变更", ops: step.ops ?? [] }, undefined, undefined, {});
      } else if (step.kind === "clarification") {
        const tool = this.tools.find((t) => t.name === "ask_clarification");
        assert.ok(tool, "缺少 ask_clarification 工具");
        await tool.execute(
          "call-clar",
          { question: step.question ?? "?", options: step.options },
          undefined,
          undefined,
          {},
        );
      }
    }
  }
  async dispose(): Promise<void> {}
}

function fakeRunner(script: ScriptStep[]): SessionRunner {
  return {
    async createSession(deps) {
      return new FakeSession(deps.tools as never, script) as never;
    },
  };
}

function makeService(opts: Partial<AssistantServiceOptions> = {}): AssistantService {
  return new AssistantService({
    workspaceDir: opts.workspaceDir ?? tmp("w5-svc-"),
    store: opts.store ?? new GraphPackageStore(opts.workspaceDir ?? tmp("w5-svc-")),
    prefabs: opts.prefabs ?? new PrefabRegistry({ workspaceDir: opts.workspaceDir ?? tmp("w5-svc-") }),
    sessionRunner: opts.sessionRunner ?? fakeRunner([]),
    publish: opts.publish,
    now: opts.now,
  });
}

async function collect(
  svc: AssistantService,
  ...args: Parameters<AssistantService["sendMessage"]>
): Promise<AssistantStreamEvent[]> {
  const events: AssistantStreamEvent[] = [];
  await svc.sendMessage(args[0], args[1], args[2], { onEvent: (ev) => events.push(ev) });
  return events;
}

test("① 多轮线程：创建 / 列表 / 重启读取", async () => {
  const ws = tmp("w5-thread-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: fakeRunner([{ kind: "text", text: "第一轮" }]),
    });
    const th = svc.createThread("g1", "需求访谈");
    assert.equal(svc.listThreads("g1").length, 1);
    const r1 = await collect(svc, "g1", th.threadId, "在吗");
    assert.equal(r1.at(-1)?.type, "assistant_turn_done");

    // 重启：新 Service 实例从磁盘读回。
    const svc2 = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: fakeRunner([{ kind: "text", text: "第二轮" }]),
    });
    const threads = svc2.listThreads("g1");
    assert.equal(threads.length, 1);
    assert.equal(threads[0]!.messageCount, 2, "user + assistant");
    const detail = svc2.getThread("g1", th.threadId);
    assert.ok(detail);
    assert.equal(detail.messages[0]!.role, "user");
    assert.equal(detail.messages[1]!.role, "assistant");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("② 纯聊天正常结束，绝不报 copilot_no_proposal", async () => {
  const svc = makeService({ sessionRunner: fakeRunner([{ kind: "text", text: "你好" }]) });
  const th = svc.createThread("g1");
  const events = await collect(svc, "g1", th.threadId, "你好");
  assert.ok(events.some((e) => e.type === "assistant_text_delta"));
  assert.ok(events.some((e) => e.type === "assistant_turn_done"));
  assert.equal(events.some((e) => e.type === "assistant_turn_error"), false);
  assert.equal(
    JSON.stringify(events).includes("copilot_no_proposal"),
    false,
    "纯聊天不得出现 copilot_no_proposal",
  );
});

test("③ 34 个受控领域工具白名单硬断言（越权 bash/write 抛安全错）", () => {
  assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
  assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES]);
  assert.throws(() => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "bash"]), /越权工具/);
  assert.throws(() => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "write"]), /越权工具/);

  const ws = tmp("w5-tools-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const tools = buildAssistantTools({ graphId: "g1", store, prefabs, sink: { submit: () => {}, latest: () => undefined } });
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      [...ASSISTANT_TOOL_NAMES].sort(),
    );
    assert.equal(tools.some((t) => ["bash", "write", "edit", "read"].includes(t.name)), false);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("④ 排障工具在真实 Daemon 数据上可读（list_runs / inspect_run_view / list_configured_models）", async () => {
  const ws = tmp("w5-inspect-");
  try {
    const daemon = await createCalciteDaemon({
      workspaceDir: ws,
      port: 0,
      token: "t",
      executorFactory: {
        async create() {
          return {
            nodeUid: "n",
            async execute() {
              return { content: "ok" };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      },
    });
    try {
      const pkg = new GraphPackageStore(ws);
      pkg.commitVersion(topo("g1"), { timestamp: 1 });
      const reg = (await fetch(`http://127.0.0.1:${daemon.address.port}/rpc`, {
        method: "POST",
        headers: { Connection: "close", "content-type": "application/json", authorization: "Bearer t" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "run.start", params: { graphId: "g1" } }),
      }).then((r) => r.json())) as any;
      const runId = reg.result.runId as string;

      const inspect = {
        listRuns: (graphId: string) => daemon.controller.runList().filter((r) => r.graphId === graphId),
        runView: (_g: string, id: string) => daemon.controller.view(id),
        runTools: (_g: string, id: string) => daemon.controller.tools(id),
        listEntries: (g: string, uid: string) => daemon.controller.archiveListEntries(g, uid),
        readBlackboard: (g: string, b?: string) => daemon.controller.blackboardRead(g, b),
        listConfiguredModels: () => [],
      };
      const tools = buildAssistantTools({
        graphId: "g1",
        store: pkg,
        prefabs: new PrefabRegistry({ workspaceDir: ws }),
        sink: { submit: () => {}, latest: () => undefined },
        inspect,
      });
      const run = async (name: string, params: unknown) => {
        const tool = tools.find((t) => t.name === name)!;
        return (await tool.execute("c", params, undefined, undefined, {} as never)) as {
          content: Array<{ text: string }>;
        };
      };
      const runs = JSON.parse((await run("list_runs", {})).content[0]!.text) as unknown[];
      assert.ok(Array.isArray(runs) && runs.length >= 1, "list_runs 应读到真实运行");
      const viewRaw = (await run("inspect_run_view", { runId })).content[0]!.text;
      const view = JSON.parse(viewRaw) as { runId: string; nodes: unknown[] };
      assert.equal(view.runId, runId);
      const models = JSON.parse((await run("list_configured_models", {})).content[0]!.text) as unknown;
      assert.ok(models !== undefined);
    } finally {
      await daemon.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("⑤ 提案轮次：内核独立复验 + assistant_proposal_ready + 流式 delta", async () => {
  const ws = tmp("w5-prop-");
  try {
    const store = new GraphPackageStore(ws);
    store.commitVersion(topo("g1"), { timestamp: 1 });
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const events: AssistantStreamEvent[] = [];
    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: fakeRunner([{ kind: "text", text: "我来改图名" }, { kind: "proposal", ops: [{ op: "update_graph_meta", patch: { name: "新名" } }] }]),
      publish: (threadId, ev) => events.push(ev as AssistantStreamEvent),
    });
    const th = svc.createThread("g1");
    const res = await svc.sendMessage("g1", th.threadId, "把图名改一下");
    assert.ok(res.message, "应返回助手消息");
    assert.equal(res.message!.proposal?.ops[0]?.op, "update_graph_meta");
    assert.ok(events.some((e) => e.type === "assistant_text_delta"), "应有流式 delta");
    assert.ok(events.some((e) => e.type === "assistant_proposal_ready"), "应推送 proposal_ready");
    // 提案经内核复验：非法 ops 会被回喂自修（此处合法，直接通过）。
    assert.ok(events.some((e) => e.type === "assistant_turn_done"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("⑥ 真实 HTTP SSE：/events/ticket kind=assistant + /events/stream?assistantThreadId", async () => {
  const ws = tmp("w5-sse-");
  try {
    const hub = new DaemonEventHub();
    const router = createRpcRouterV2({ workspaceDir: ws });
    const server = new CalciteDaemonServer({ workspace: ws, port: 0, token: "t", router, hub });
    const addr = await server.start();
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const ticket = (await fetch(`${base}/events/ticket`, {
        method: "POST",
        headers: { Connection: "close", "content-type": "application/json", authorization: "Bearer t" },
        body: JSON.stringify({ kind: "assistant", id: "th-1" }),
      }).then((r) => r.json())) as any;
      assert.equal(ticket.kind, "assistant");

      const receivedPromise = new Promise<string>((resolve, reject) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        fetch(`${base}/events/stream?assistantThreadId=th-1&ticket=${ticket.ticket}`, { signal: controller.signal })
          .then(async (res) => {
            assert.equal(res.status, 200);
            const reader = (res.body as any).getReader();
            const dec = new TextDecoder();
            let buf = "";
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              if (buf.includes('"assistant_text_delta"')) {
                clearTimeout(timer);
                resolve(buf);
                return;
              }
            }
            resolve(buf);
          })
          .catch(reject);
      });
      // 连接建立后发布流式帧。
      await new Promise((r) => setTimeout(r, 100));
      hub.publishAssistantEvent("th-1", {
        type: "assistant_text_delta",
        threadId: "th-1",
        turnId: "turn-1",
        delta: "hi",
      });
      const received = await receivedPromise;
      assert.ok(received.includes("assistant_text_delta"));
    } finally {
      await server.close("test");
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("⑦ assistant.draft_field 返回结构化草稿且不修改图版本", async () => {
  const ws = tmp("w5-draft-");
  try {
    const store = new GraphPackageStore(ws);
    store.commitVersion(topo("g1"), { timestamp: 1 });
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const draftText = "专注前端交互与可访问性，产出简洁中文说明。";
    const svc = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: {
        async createSession(deps) {
          return {
            async run() {},
            getActiveToolNames: () => [],
            getLastAssistantText: () => draftText,
            async dispose() {},
          } as never;
        },
      },
    });
    const before = store.loadTopology("g1")?.version;
    const out = await svc.draftField("g1", "n_source", "persona", "简洁中文");
    assert.equal(out.draft, draftText);
    assert.ok(out.rationale);
    assert.equal(store.loadTopology("g1")?.version, before, "草稿不得改图版本");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("⑧ 缺线程 → ResourceNotFoundError；abortTurn 未进行 → aborted=false", async () => {
  const svc = makeService({ sessionRunner: fakeRunner([]) });
  await assert.rejects(() => svc.sendMessage("g1", "nope", "hi"), ResourceNotFoundError);
  const th = svc.createThread("g1");
  await svc.sendMessage("g1", th.threadId, "hi");
  const r = await svc.abortTurn(th.threadId);
  assert.equal(r.aborted, false);
});

test("⑨ Stage 4 回归：POST /events/ticket 兼容 { kind: 'assistant', threadId }（不再 400）", async () => {
  const ws = tmp("w5-ticket-compat-");
  const agentDir = tmp("w5-ticket-agent-");
  const token = "t-compat-ticket";
  const daemon = await createCalciteDaemon({ workspaceDir: ws, agentDir, token, port: 0, host: "127.0.0.1" });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const res = await fetch(`${base}/events/ticket`, {
      method: "POST",
      headers: { Connection: "close", "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ kind: "assistant", threadId: "th-compat-1" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ticket: string; kind: string; id: string };
    assert.equal(body.kind, "assistant");
    assert.equal(body.id, "th-compat-1");
    assert.ok(body.ticket.length >= 16);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});
