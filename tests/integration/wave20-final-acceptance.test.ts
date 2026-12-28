/**
 * Wave 20 · W20-8 终态验收门 + submit_spec 运行时集成 + Stage 3 契约门禁回归。
 *
 * 覆盖：
 * 1. 条件分支全不命中 → 全 skipped 不再误判 completed，而是 blocked(blocked_no_sink_output)，
 *    且经 Daemon run.view 投影出 finalReason / acceptance.missingSink；
 * 2. 正常 sink 落盘 → completed(ok) + acceptance.sinkArtifacts / missingSink=[]；
 * 3. sink 产物写盘失败 → failed(node_failed)；
 * 4. 无 sink 节点图 → completed(ok)；
 * 5. Judge 无结构化 verdict（W20-8 supersede specs/03 §2 Step 5）：
 *    - 无 error 出边 → 契约修复重试一次后仍缺失 → judge_missing_verdict → failed；
 *    - 有 error 出边 → 沿 error 边降级并交付 sink → completed；
 * 6. submit_spec 运行时全链路集成：MessageFlowRuntimeV2 + PiNodeExecutorV2 原子写载体并交付 plan；
 * 7. Stage 3 硬门禁：RunStatus/RunFinalReason 前后端联合一致 + daemon 零 maxConcurrent: 4 残留。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ArtifactStore,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeInstanceDef,
  NodeResultV2,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import { RunViewProjector } from "@calcite/audit";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";
import {
  PiNodeExecutorV2,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

const TOKEN = "wave20-final-acceptance";
const BUILTIN_BY_ID = new Map(BUILTIN_PREFABS.map((p) => [p.id, p]));

function makePrefabs(workspaceDir: string): PrefabRegistry {
  const reg = new PrefabRegistry({ workspaceDir });
  reg.loadAll();
  return reg;
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function prefabNode(
  uid: string,
  prefabId: string,
  patch: Partial<NodeInstanceDef> = {},
): NodeInstanceDef {
  const def = BUILTIN_BY_ID.get(prefabId);
  assert.ok(def, `builtin prefab missing: ${prefabId}`);
  return {
    uid,
    primitive: def.primitive,
    prefabId: def.id,
    syncedPrefabVersion: def.version,
    overrides: patch.overrides ?? {},
    lifecycle: patch.lifecycle ?? "active",
    execMode: patch.execMode ?? "active",
  };
}

function makeTopology(
  graphId: string,
  nodes: NodeInstanceDef[],
  edges: Array<{
    id: string;
    from: string;
    to: string;
    kind?: "required" | "optional" | "conditional" | "reject" | "error";
    conditionRoute?: string;
  }>,
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: graphId,
    name: graphId,
    version: 1,
    profileTags: [],
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(
      edges.map((e) => [
        e.id,
        {
          id: e.id,
          from: e.from,
          to: e.to,
          kind: e.kind ?? "required",
          enabled: true,
          ...(e.conditionRoute !== undefined ? { conditionRoute: e.conditionRoute } : {}),
        },
      ]),
    ),
    blackboard: {},
    maxLoopCount: 2,
  };
}

function scriptedFactory(
  handlers: Record<string, (input: string, entry: number) => NodeResultV2>,
  counts: Record<string, number> = {},
): ExecutorFactoryV2 {
  return {
    async create(node) {
      return {
        nodeUid: node.uid,
        async execute(req): Promise<NodeResultV2> {
          counts[node.uid] = (counts[node.uid] ?? 0) + 1;
          const fn = handlers[node.uid];
          return fn ? fn(req.input, req.entry) : { content: req.input };
        },
        async reset() {},
        refresh() {},
        dispose() {},
      };
    },
  };
}

async function rpc(base: string, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}/rpc`, {
    method: "POST",
    headers: { Connection: "close", "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function waitRun(base: string, runId: string, accepted: string[], timeoutMs = 15000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { body } = await rpc(base, "run.view", { runId });
    const status = body.result?.status;
    if (status !== undefined && accepted.includes(status)) return body.result;
    if (Date.now() > deadline) throw new Error(`run 超时：${JSON.stringify(body).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

test("W20-8：条件分支全不命中导致 sink 全 skipped → blocked(blocked_no_sink_output) 且 run.view 透出 missingSink", async () => {
  const ws = tmp("calcite-w20-nosink-ws-");
  const agentDir = tmp("calcite-w20-nosink-agent-");
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: scriptedFactory({
      router: () => ({ content: "走 C 分支", route: "C" }),
    }),
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await rpc(base, "workspace.create_graph", { graphId: "g-nosink", name: "g-nosink" });
    const applied = await rpc(base, "graph.apply", {
      graphId: "g-nosink",
      baseVersion: 1,
      idempotencyKey: "init-nosink",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        {
          op: "instantiate_prefab",
          uid: "router",
          prefabId: "builtin:router",
          overrides: {
            outputContract: { mode: "route", toolName: "judge_decision", routes: ["A", "B", "C"] },
          },
        },
        { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "router", kind: "required", enabled: true } },
        {
          op: "add_edge",
          edge: { id: "eA", from: "router", to: "snk", kind: "conditional", conditionRoute: "A", enabled: true },
        },
      ],
    });
    assert.equal(applied.body.result.ok, true, JSON.stringify(applied.body));

    const started = await rpc(base, "run.start", { graphId: "g-nosink" });
    const runId = started.body.result.runId as string;
    const view = await waitRun(base, runId, ["blocked", "completed", "failed"]);

    assert.equal(view.status, "blocked", "全部 sink 被 skipped 不得误报 completed");
    assert.equal(view.finalReason, "blocked_no_sink_output");
    assert.deepEqual(view.acceptance.missingSink, ["snk"]);
    assert.deepEqual(view.acceptance.sinkArtifacts, []);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W20-8：正常 sink 产物落盘 → completed(ok) + run.view 透出 sinkArtifacts", async () => {
  const ws = tmp("calcite-w20-sinkok-ws-");
  const agentDir = tmp("calcite-w20-sinkok-agent-");
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: scriptedFactory({
      w: () => ({ content: "# 交付文档\n\n已通过验收。" }),
    }),
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    await rpc(base, "workspace.create_graph", { graphId: "g-sinkok", name: "g-sinkok" });
    const applied = await rpc(base, "graph.apply", {
      graphId: "g-sinkok",
      baseVersion: 1,
      idempotencyKey: "init-sinkok",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "w", prefabId: "builtin:engineer" },
        {
          op: "instantiate_prefab",
          uid: "snk",
          prefabId: "builtin:sink-artifact",
          overrides: { sink: { outputPath: "reports/final.md" } },
        },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "w", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "w", to: "snk", kind: "required", enabled: true } },
      ],
    });
    assert.equal(applied.body.result.ok, true);

    const started = await rpc(base, "run.start", { graphId: "g-sinkok" });
    const runId = started.body.result.runId as string;
    const view = await waitRun(base, runId, ["completed", "blocked", "failed"]);

    assert.equal(view.status, "completed");
    assert.equal(view.finalReason, "ok");
    assert.deepEqual(view.acceptance.sinkArtifacts, ["reports/final.md"]);
    assert.deepEqual(view.acceptance.missingSink, []);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W20-8：sink 产物写入失败 → failed(node_failed)；无 sink 节点图 → completed(ok)", async () => {
  const ws = tmp("calcite-w20-sinkfail-ws-");
  try {
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const prefabs = makePrefabs(ws);
    // 1. sink 写入失败 → failed
    const failGraph = makeTopology(
      "g-sinkfail",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("snk", "builtin:sink-artifact", { overrides: { sink: { outputPath: "out.md" } } }),
      ],
      [{ id: "e1", from: "src", to: "snk" }],
    );
    const brokenArtifacts: ArtifactStore = {
      async write(w) {
        return { ok: false, path: w.path, version: 0, conflict: "disk_full", error: "产物写入冲突 409" };
      },
      async read() { return undefined; },
    };
    const rtFail = new MessageFlowRuntimeV2({
      topology: failGraph,
      prefabs,
      archive,
      executors: scriptedFactory({}),
      artifacts: brokenArtifacts,
    });
    const repFail = await rtFail.run({ graphId: "g-sinkfail", branchId: "main", target: { mode: "full" } });
    assert.equal(repFail.status, "failed");
    assert.equal(repFail.finalReason, "node_failed");
    assert.deepEqual(repFail.demandedSinks, ["snk"]);
    assert.deepEqual(repFail.completedSinks, []);

    // 2. 无 sink 节点的图 → completed(ok)
    const noSinkGraph = makeTopology(
      "g-nosink-node",
      [prefabNode("src", "builtin:source-task"), prefabNode("w", "builtin:engineer")],
      [{ id: "e1", from: "src", to: "w" }],
    );
    const rtOk = new MessageFlowRuntimeV2({
      topology: noSinkGraph,
      prefabs,
      archive,
      executors: scriptedFactory({ w: () => ({ content: "ok" }) }),
    });
    const repOk = await rtOk.run({ graphId: "g-nosink-node", branchId: "main", target: { mode: "full" } });
    assert.equal(repOk.status, "completed");
    assert.equal(repOk.finalReason, "ok");
    assert.deepEqual(repOk.demandedSinks, []);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W20-8（supersede specs/03）：judge 无结构化 verdict → 无 error 边判 failed；有 error 边走降级 completed", async () => {
  const ws = tmp("calcite-w20-judge-verdict-");
  try {
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const prefabs = makePrefabs(ws);

    // 场景 A：无 error 出边 → 契约修复重试一次仍无 verdict → failed
    const countsA: Record<string, number> = {};
    const graphA = makeTopology(
      "g-judge-no-err",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("judge", "builtin:inspector"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        { id: "e1", from: "src", to: "judge" },
        { id: "e2", from: "judge", to: "snk" },
      ],
    );
    const rtA = new MessageFlowRuntimeV2({
      topology: graphA,
      prefabs,
      archive,
      executors: scriptedFactory({ judge: () => ({ content: "我觉得还行但没调工具" }) }, countsA),
    });
    const repA = await rtA.run({ graphId: "g-judge-no-err", branchId: "main", target: { mode: "full" } });
    assert.equal(countsA.judge, 2, "judge 缺 verdict 应享一次定向契约修复重试");
    assert.equal(repA.status, "failed");
    assert.equal(repA.finalReason, "node_failed");
    assert.equal(repA.nodeStatuses.judge, "failed");
    assert.ok(
      repA.events.some((e) => e.type === "node_failed" && e.data?.error === "judge_missing_verdict"),
    );

    // 场景 B：有 error 出边 → 路由至降级节点，judge 标 complete，sink 交付 → completed
    const countsB: Record<string, number> = {};
    const graphB = makeTopology(
      "g-judge-with-err",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("judge", "builtin:inspector"),
        prefabNode("fallback", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        { id: "e1", from: "src", to: "judge" },
        { id: "e2", from: "judge", to: "snk" },
        { id: "eErr", from: "judge", to: "fallback", kind: "error" },
        { id: "e3", from: "fallback", to: "snk" },
      ],
    );
    const rtB = new MessageFlowRuntimeV2({
      topology: graphB,
      prefabs,
      archive,
      executors: scriptedFactory(
        {
          judge: () => ({ content: "没调工具" }),
          fallback: (input) => ({ content: `已人工兜底：${input}` }),
        },
        countsB,
      ),
    });
    const repB = await rtB.run({ graphId: "g-judge-with-err", branchId: "main", target: { mode: "full" } });
    assert.equal(repB.status, "completed");
    assert.equal(repB.finalReason, "ok");
    assert.equal(repB.nodeStatuses.judge, "complete", "有 error 边兜底时 judge 应标 complete");
    assert.equal(countsB.fallback, 1);
    assert.match(repB.outputs.snk ?? "", /judge_missing_verdict/);
    assert.ok(
      repB.events.some((e) => e.type === "node_error_routed" && e.data?.error === "judge_missing_verdict"),
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W20 submit_spec 运行时全链路集成：原子写载体 + plan 透传给下游节点", async () => {
  const ws = tmp("calcite-w20-submitspec-rt-");
  try {
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const prefabs = makePrefabs(ws);
    const carrierRel = ".calcite/specs/wave-20-carrier.md";
    const graph = makeTopology(
      "g-submit-spec",
      [
        prefabNode("src", "builtin:source-task", {
          overrides: { source: { defaultContent: "产出 Wave 20 详案并拆解任务" } },
        }),
        prefabNode("plan", "builtin:planner", {
          overrides: { specCarrierPath: carrierRel },
        }),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        { id: "e1", from: "src", to: "plan" },
        { id: "e2", from: "plan", to: "snk" },
      ],
    );

    const factory: ExecutorFactoryV2 = {
      async create(node, ctx) {
        return new PiNodeExecutorV2({
          node,
          ctx,
          sessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
            const tool = args.customTools.find((t) => t.name === "submit_spec");
            assert.ok(tool, "配置 specCarrierPath 的 planner 必须挂载 submit_spec");
            return {
              subscribe: () => () => {},
              async prompt() {
                const res: any = await tool.execute(
                  "call-spec-1",
                  {
                    spec: "# Wave 20 载体\n\n- W20-8 终态验收门",
                    tasks: ["W20-8 终态验收门", "Stage 4 实机封版"],
                  },
                  undefined,
                  undefined,
                  undefined as never,
                );
                assert.notEqual(res.isError, true, JSON.stringify(res));
              },
              async sendUserMessage() {},
              async abort() {},
              dispose() {},
              getLastAssistantText: () => "已通过 submit_spec 提交详案与计划",
              getSessionStats: () => ({
                tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
                cost: 0.001,
              }),
              getActiveToolNames: () => args.tools,
              refreshContext() {},
            };
          },
        });
      },
    };

    const runtime = new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      executors: factory,
    });
    const report = await runtime.run({ graphId: "g-submit-spec", branchId: "main", target: { mode: "full" } });

    assert.equal(report.status, "completed");
    assert.equal(report.finalReason, "ok");
    const carrierContent = readFileSync(join(ws, carrierRel), "utf8");
    assert.match(carrierContent, /W20-8 终态验收门/);
    const deliveredPlan = JSON.parse(report.outputs.snk ?? "[]");
    assert.deepEqual(deliveredPlan, ["W20-8 终态验收门", "Stage 4 实机封版"]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W20 Stage 3 硬门禁：RunStatus/RunFinalReason 前后端联合一致 + daemon 零 maxConcurrent: 4", () => {
  const root = process.cwd();
  const readDirTs = (dir: string): string =>
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .map((entry) => readFileSync(join(dir, entry.name), "utf8"))
      .join("\n");
  const contractSrc = [
    readFileSync(join(root, "packages", "contract", "src", "v2-types.ts"), "utf8"),
    readDirTs(join(root, "packages", "contract", "src", "domain")),
  ].join("\n");
  const uiSrc = readFileSync(join(root, "apps", "workbench", "web", "src", "types.ts"), "utf8");

  const extractUnion = (src: string, name: string): string[] => {
    const m = src.match(new RegExp(`export type ${name}\\s*=([\\s\\S]*?);`));
    assert.ok(m, `未找到 ${name} 联合定义`);
    return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!).sort();
  };

  assert.deepEqual(
    extractUnion(uiSrc, "RunStatus"),
    extractUnion(contractSrc, "RunStatus"),
    "前端 types.ts 与 contract RunStatus 联合必须完全一致",
  );
  assert.deepEqual(
    extractUnion(uiSrc, "RunFinalReason"),
    extractUnion(contractSrc, "RunFinalReason"),
    "前端 types.ts 与 contract RunFinalReason 联合必须完全一致",
  );

  const rcSrc = [
    readFileSync(join(root, "apps", "daemon", "src", "run-controller.ts"), "utf8"),
    readDirTs(join(root, "apps", "daemon", "src", "modules", "runs")),
  ].join("\n");
  assert.equal(
    /maxConcurrent\s*:\s*4\b/.test(rcSrc),
    false,
    "apps/daemon/src/run-controller.ts 及 modules/runs 不得残留硬编码 maxConcurrent: 4",
  );
});

test("W20-8 红队回归 P1-1：error 边目标同挂未命中条件分支时不被提前 skipped，错误载荷完整交付", async () => {
  const ws = tmp("calcite-w20-redteam-p1-1-");
  try {
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const prefabs = makePrefabs(ws);
    // 确定性复现：router 为 judge 的 required 上游，router 必然先完成并把 conditional A 标死。
    const graph = makeTopology(
      "g-err-cond-hybrid",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("router", "builtin:inspector", {
          overrides: { outputContract: { mode: "route", routes: ["A", "B"] } },
        }),
        prefabNode("judge", "builtin:inspector"),
        prefabNode("fallback", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        { id: "e0", from: "src", to: "router" },
        { id: "e1", from: "router", to: "judge" },
        { id: "eCondA", from: "router", to: "fallback", kind: "conditional", conditionRoute: "A" },
        { id: "eErr", from: "judge", to: "fallback", kind: "error" },
        { id: "eOut", from: "fallback", to: "snk" },
      ],
    );
    const counts: Record<string, number> = {};
    const rt = new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      executors: scriptedFactory(
        {
          router: () => ({ content: "走 B", route: "B" }),
          judge: () => ({ content: "未调用工具" }),
          fallback: (input) => ({ content: `兜底接管：${input}` }),
        },
        counts,
      ),
    });
    const rep = await rt.run({ graphId: "g-err-cond-hybrid", branchId: "main", target: { mode: "full" } });
    assert.equal(rep.status, "completed");
    assert.equal(rep.finalReason, "ok");
    assert.equal(counts.fallback, 1, "fallback 必须被 error 载荷唤醒一次");
    assert.match(rep.outputs.snk ?? "", /judge_missing_verdict/);

    // 对照：router 未命中 A 且 judge 正常 PASS → fallback 正常 skipped，judge→snk 汇合不死锁
    const graphPass = makeTopology(
      "g-err-cond-pass",
      [
        prefabNode("src", "builtin:source-task"),
        prefabNode("router", "builtin:inspector", {
          overrides: { outputContract: { mode: "route", routes: ["A", "B"] } },
        }),
        prefabNode("judge", "builtin:inspector"),
        prefabNode("fallback", "builtin:engineer"),
        prefabNode("snk", "builtin:sink-artifact"),
      ],
      [
        { id: "e0", from: "src", to: "router" },
        { id: "e1", from: "router", to: "judge" },
        { id: "eCondA", from: "router", to: "fallback", kind: "conditional", conditionRoute: "A" },
        { id: "eErr", from: "judge", to: "fallback", kind: "error" },
        { id: "ePass", from: "judge", to: "snk" },
        { id: "eOut", from: "fallback", to: "snk" },
      ],
    );
    const countsPass: Record<string, number> = {};
    const rtPass = new MessageFlowRuntimeV2({
      topology: graphPass,
      prefabs,
      archive,
      executors: scriptedFactory(
        {
          router: () => ({ content: "走 B", route: "B" }),
          judge: () => ({ content: "通过", verdict: "PASS" }),
          fallback: () => ({ content: "不应执行" }),
        },
        countsPass,
      ),
    });
    const repPass = await rtPass.run({ graphId: "g-err-cond-pass", branchId: "main", target: { mode: "full" } });
    assert.equal(repPass.status, "completed");
    assert.equal(repPass.finalReason, "ok");
    assert.equal(countsPass.fallback ?? 0, 0);
    assert.equal(repPass.nodeStatuses.fallback, "skipped");
    assert.equal(repPass.nodeStatuses.snk, "complete");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W20-8 红队回归 P1-2：混合条件分支（A 命中、B 跳过）时 run.view.acceptance.missingSink 不误报 sinkB", async () => {
  const ws = tmp("calcite-w20-redteam-p1-2-ws-");
  const agentDir = tmp("calcite-w20-redteam-p1-2-agent-");
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir,
    port: 0,
    token: TOKEN,
    executorFactory: scriptedFactory({
      router: () => ({ content: "选 A", route: "A" }),
    }),
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  try {
    const gRes = await rpc(base, "workspace.create_graph", { graphId: "g-branch-sinks", name: "双分支双 Sink" });
    assert.equal(gRes.status, 200);
    const applyRes = await rpc(base, "graph.apply", {
      graphId: "g-branch-sinks",
      baseVersion: 1,
      idempotencyKey: "init-branch-sinks",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        {
          op: "instantiate_prefab",
          uid: "router",
          prefabId: "builtin:inspector",
          overrides: { outputContract: { mode: "route", routes: ["A", "B"] } },
        },
        {
          op: "instantiate_prefab",
          uid: "sinkA",
          prefabId: "builtin:sink-artifact",
          overrides: { sink: { outputPath: "reports/a.md", format: "markdown" } },
        },
        {
          op: "instantiate_prefab",
          uid: "sinkB",
          prefabId: "builtin:sink-artifact",
          overrides: { sink: { outputPath: "reports/b.md", format: "markdown" } },
        },
        { op: "add_edge", edge: { id: "e0", from: "src", to: "router", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "eA", from: "router", to: "sinkA", kind: "conditional", conditionRoute: "A", enabled: true } },
        { op: "add_edge", edge: { id: "eB", from: "router", to: "sinkB", kind: "conditional", conditionRoute: "B", enabled: true } },
      ],
    });
    assert.equal(applyRes.status, 200, JSON.stringify(applyRes.body));

    const startRes = await rpc(base, "run.start", { graphId: "g-branch-sinks" });
    assert.equal(startRes.status, 200, JSON.stringify(startRes.body));
    const runId = startRes.body.result.runId as string;

    const view = await waitRun(base, runId, ["completed", "failed", "blocked"]);
    assert.equal(view.status, "completed");
    assert.equal(view.finalReason, "ok");
    assert.deepEqual(view.acceptance.sinkArtifacts, ["reports/a.md"]);
    assert.deepEqual(view.acceptance.missingSink, [], "未命中的 sinkB 不应被误报为 missingSink");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("W20 红队回归 P2-1 & P2-3：时间旅行 run_paused 投影为 paused + 纯 tool-call 无文本回复不被 model_empty_response 误杀", async () => {
  // P2-1：RunViewProjector 时间旅行对 run_paused 投影为 paused
  const projector = new RunViewProjector();
  const projected = projector.project({
    run: {
      schemaVersion: 2,
      runId: "r-tt",
      graphId: "g1",
      graphVersion: 1,
      branchId: "main",
      status: "completed",
      goal: { text: "测试", source: "user_supplied" },
      createdAt: 1,
    },
    events: [
      { seq: 1, type: "run_started", timestamp: 1, data: {} },
      { seq: 2, type: "run_paused", timestamp: 2, data: {} },
      { seq: 3, type: "run_resumed", timestamp: 3, data: {} },
      { seq: 4, type: "run_ended", timestamp: 4, data: { status: "completed", finalReason: "ok" } },
    ],
    slots: [],
    traces: [],
    asOfSeq: 2,
  });
  assert.equal(projected.status, "paused", "时间旅行在 run_paused 处必须投影为 paused 而非 waiting");

  // P2-3：纯 tool-call 无文本且 provider 未回 usage 的合法回合不应触发 model_empty_response
  const ws = tmp("calcite-w20-redteam-p2-3-");
  try {
    const prefabs = makePrefabs(ws);
    const graph = makeTopology(
      "g-tool-only",
      [prefabNode("src", "builtin:source-task"), prefabNode("w", "builtin:engineer")],
      [{ id: "e1", from: "src", to: "w" }],
    );
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const rt = new MessageFlowRuntimeV2({
      topology: graph,
      prefabs,
      archive,
      executors: {
        async create(node, ctx) {
          return new PiNodeExecutorV2({
            node,
            ctx,
            sessionFactory: async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
              let listener: ((ev: any) => void) | null = null;
              return {
                subscribe(fn) {
                  listener = fn;
                  return () => {
                    listener = null;
                  };
                },
                async prompt() {
                  listener?.({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: "README.md" } });
                  listener?.({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", isError: false, result: "ok" });
                },
                async sendUserMessage() {},
                async abort() {},
                dispose() {},
                getLastAssistantText: () => "",
                getSessionStats: () => ({
                  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  cost: 0,
                }),
                getActiveToolNames: () => args.tools,
                refreshContext() {},
              };
            },
          });
        },
      },
    });
    const rep = await rt.run({ graphId: "g-tool-only", branchId: "main", target: { mode: "full" } });
    assert.equal(rep.status, "completed", "纯 tool-call 无文本合法回合不应被 model_empty_response 误杀");
    assert.equal(rep.nodeStatuses.w, "complete");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
