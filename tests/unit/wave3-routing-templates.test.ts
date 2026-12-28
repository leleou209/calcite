/** W3-2/W3-3：动态模型路由、模板与 120ms 流式节流单元测试。 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  NodeConfig,
  NodeRequestV2,
} from "@calcite/contract";
import { ModelNotConfiguredError } from "@calcite/contract";
import {
  CalciteModelService,
  DefaultExecutorFactoryV2,
  PiNodeExecutorV2,
  type PiSessionLike,
} from "@calcite/node-agent";
import { buildTemplate, isTemplateName, TEMPLATE_NAMES } from "../../apps/daemon/src/templates.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-wave3-rt-"));
}

function config(patch: Partial<NodeConfig> = {}): NodeConfig {
  return {
    label: "节点",
    persona: "p",
    toolMode: "readonly",
    tools: ["read"],
    references: [],
    outputContract: { mode: "text" },
    joinPolicy: "AND",
    retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
    blackboardReads: [],
    blackboardWrites: [],
    workspaceIsolation: "shared",
    snapshotBeforeRun: false,
    ...patch,
  };
}

function worker(uid: string, patch: Partial<NodeConfig> = {}): CompiledNodePlan {
  return {
    uid,
    primitive: "worker",
    execMode: "active",
    config: config(patch),
    configHash: "cfg",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

function ctx(): ExecutorCreateContextV2 {
  return {
    workspaceDir: tmp(),
    graphId: "g",
    runId: "r",
    branchId: "main",
  };
}

test("模板：multi_loop_dev / parallel_review 与三场景模板使用真实 builtin ID + 300×200 非重叠现代布局", () => {
  assert.deepEqual([...TEMPLATE_NAMES], [
    "blank",
    "multi_loop_dev",
    "parallel_review",
    "assistant_to_delivery",
    "app_headless_flow",
    "zero_agent_local_app",
    "langgraph_react_agent",
    "copy_image_to_video",
    "supervised_diffusion_swarm",
  ]);
  assert.equal(isTemplateName("multi_loop_dev"), true);
  assert.equal(isTemplateName("langgraph_react_agent"), true);
  assert.equal(isTemplateName("copy_image_to_video"), true);
  assert.equal(isTemplateName("supervised_diffusion_swarm"), true);
  assert.equal(isTemplateName("nope"), false);

  const dev = buildTemplate("multi_loop_dev", "g", "多循环")!;
  assert.equal(Object.keys(dev.topology.nodes).length, 5);
  assert.equal(dev.topology.maxLoopCount, 3);
  const ids = Object.values(dev.topology.nodes).map((n) => n.prefabId);
  for (const id of ids) assert.ok(id?.startsWith("builtin:"), `真实 builtin ID：${id}`);
  assert.ok(Object.values(dev.topology.edges).some((e) => e.kind === "reject"));
  assert.equal(dev.layout.nodes.n_engineer!.w, 300);
  assert.equal(dev.layout.nodes.n_engineer!.h, 200);
  assert.ok(dev.layout.nodes.n_engineer!.x - dev.layout.nodes.n_planner!.x >= 380, "相邻节点水平间距不重叠");

  const par = buildTemplate("parallel_review", "g", "并行评审")!;
  assert.equal(par.topology.nodes.n_inspector.overrides.joinPolicy, "AND");
  assert.equal(par.topology.nodes.n_worker_a.overrides.workspaceIsolation, "worktree");
  assert.equal(buildTemplate("blank", "g", "空白"), undefined);
});

test("DefaultExecutorFactoryV2：modelService 三级路由成功，未配置抛 ModelNotConfiguredError", async () => {
  const dir = tmp();
  try {
    const service = await CalciteModelService.create({ agentDir: dir });
    await service.upsertCustomProvider({
      providerId: "acme",
      name: "Acme",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      models: [{ id: "coder" }],
    });
    const factory = new DefaultExecutorFactoryV2({ modelService: service });
    const exec = await factory.create(worker("n1", { model: "acme/coder" }), ctx());
    assert.ok(exec instanceof PiNodeExecutorV2);

    const empty = await CalciteModelService.create({ agentDir: tmp() });
    const factory2 = new DefaultExecutorFactoryV2({ modelService: empty });
    await assert.rejects(
      () => factory2.create(worker("n2"), ctx()),
      (err: unknown) => err instanceof ModelNotConfiguredError && err.code === "MODEL_NOT_CONFIGURED",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PiNodeExecutorV2：120ms 节流合并流式 delta 并在 message_end 强刷", async () => {
  const received: Array<{ channel: string; delta: string }> = [];
  let listener: ((event: unknown) => void) | undefined;
  const session: PiSessionLike = {
    subscribe: (fn) => {
      listener = fn;
      return () => {};
    },
    prompt: async () => {
      for (let i = 0; i < 10; i++) {
        listener?.({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
      }
      listener?.({ type: "message_end", message: { role: "assistant", usage: { input: 1, output: 1, cacheRead: 0 } } });
    },
    sendUserMessage: async () => {},
    abort: async () => {},
    dispose: () => {},
    getLastAssistantText: () => "",
    getSessionStats: () => ({ tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
  };
  const executor = new PiNodeExecutorV2({
    node: worker("n1"),
    ctx: ctx(),
    sessionFactory: async () => session,
    hooks: {
      onStreamDelta: (p) => received.push({ channel: p.channel, delta: p.delta }),
    },
    streamThrottleMs: 5,
  });
  const req: NodeRequestV2 = { node: worker("n1"), input: "hi", entry: 1, blackboardSlice: {}, cwd: ctx().workspaceDir };
  await executor.execute(req);
  await new Promise((r) => setTimeout(r, 20));
  const text = received.filter((r) => r.channel === "text").map((r) => r.delta).join("");
  assert.equal(text, "xxxxxxxxxx", "节流合并后不丢字符");
  assert.ok(received.length < 10, "已合并，不是每 delta 一帧");
  executor.dispose();
});

test("模板：parallel_review 双分支 + AND 汇合 + reject 回流", () => {
  const par = buildTemplate("parallel_review", "g", "并行评审")!;
  assert.equal(Object.keys(par.topology.nodes).length, 5);
  const edges = Object.values(par.topology.edges);
  assert.ok(edges.filter((e) => e.from === "n_source").length >= 2);
  assert.ok(edges.some((e) => e.kind === "reject" && e.from === "n_inspector"));
  assert.equal(par.layout.nodes.n_worker_b!.y, 400);
  assert.ok(par.layout.nodes.n_worker_b!.y - par.layout.nodes.n_worker_a!.y >= 290, "并行双分支垂直间距不重叠");
});

test("DefaultExecutorFactoryV2：sessionFactory 路径无需 modelService", async () => {
  const factory = new DefaultExecutorFactoryV2({
    sessionFactory: async () => ({
      subscribe: () => () => {},
      prompt: async () => {},
      sendUserMessage: async () => {},
      abort: async () => {},
      dispose: () => {},
      getLastAssistantText: () => "",
      getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
    }),
  });
  const exec = await factory.create(worker("n1"), ctx());
  assert.ok(exec instanceof PiNodeExecutorV2);
});

test("DefaultExecutorFactoryV2：subgraph 未注入 runSubgraph 报错，注入后可用", async () => {
  const cfg = config({ subgraph: { targetGraphId: "child", targetVersion: 1, inputMap: {}, outputMap: {} } });
  const sub: CompiledNodePlan = {
    ...worker("sub"),
    primitive: "subgraph",
    config: cfg,
  };
  const noRunner = new DefaultExecutorFactoryV2({});
  await assert.rejects(() => noRunner.create(sub, ctx()), /runSubgraph/);

  const withRunner = new DefaultExecutorFactoryV2({
    runSubgraph: async () => ({ output: "ok", outputs: { sink: "ok" } }),
  });
  const exec = await withRunner.create(sub, ctx());
  assert.equal(exec.nodeUid, "sub");
});
