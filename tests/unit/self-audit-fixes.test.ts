/**
 * 实机自审修复回归测试：
 * - P0-1：conditional 边 route 未命中 → 发射 node_route_unmatched + 下游 skipped reason="route_unmatched"；
 *         diagnoseGraphV2 校验 conditional 出边 conditionRoute 与源节点 routes 集合一致；
 *         PiNodeExecutorV2 自动以 conditionalOutgoing 作为 judge_decision 路由白名单拦截自由文本。
 * - P0-2 / P1-4 / P1-5：RunView 非时间旅行 asOfSeq >= max(events.seq)、claim ⊆ nodes、rejected 节点透出 lastVerdict="REJECT"。
 * - P0-3：provider 无 usage 时 PiNodeExecutorV2 产出 estimated:true 非零估算费用，RuntimeV2 发射 cost_usage_missing 事件。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CompiledNodePlan,
  EdgeDefV2,
  ExecutorFactoryV2,
  GraphTopologyDef,
  NodeExecutorV2,
  NodeInstanceDef,
  NodeRequestV2,
  NodeResultV2,
  RunMetaFile,
  RuntimeEvent,
  SlotEntryRecord,
} from "@calcite/contract";
import { compileGraphV2, diagnoseGraphV2 } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { SlotArchiveStore } from "@calcite/archive";
import { FileArtifactStore } from "@calcite/artifacts";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { RunViewProjector } from "@calcite/audit";
import { PiNodeExecutorV2, type PiSessionCreateArgs, type PiSessionLike } from "@calcite/node-agent";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeEdge(
  id: string,
  from: string,
  to: string,
  kind: EdgeDefV2["kind"] = "required",
  extra: Partial<EdgeDefV2> = {},
): EdgeDefV2 {
  return { id, from, to, kind, enabled: true, ...extra };
}

function makeTopology(nodes: NodeInstanceDef[], edges: EdgeDefV2[]): GraphTopologyDef {
  const nodeMap: Record<string, NodeInstanceDef> = {};
  for (const n of nodes) nodeMap[n.uid] = n;
  const edgeMap: Record<string, EdgeDefV2> = {};
  for (const e of edges) edgeMap[e.id] = e;
  return {
    schemaVersion: 2,
    id: "g-self-audit",
    name: "Self Audit Fixes",
    version: 1,
    profileTags: [],
    maxLoopCount: 3,
    nodes: nodeMap,
    edges: edgeMap,
    blackboard: {},
  };
}

test("P0-1 Runtime：conditional 边 route 未命中时发射 node_route_unmatched 且下游 reason=route_unmatched", async (t) => {
  const ws = tmpDir("calcite-route-unmatched-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const topo = makeTopology(
    [
      { uid: "src", primitive: "source", prefabId: "builtin:source-task", overrides: {}, lifecycle: "active", execMode: "active" },
      {
        uid: "router",
        primitive: "script",
        overrides: {
          label: "路由器",
          script: { runtime: "js", command: "", code: "return { content: 'ok', route: 'free-text-not-in-edges' };" },
        },
        lifecycle: "active",
        execMode: "active",
      },
      { uid: "yes_sink", primitive: "sink", prefabId: "builtin:sink-artifact", overrides: {}, lifecycle: "active", execMode: "active" },
      { uid: "no_sink", primitive: "sink", prefabId: "builtin:sink-artifact", overrides: {}, lifecycle: "active", execMode: "active" },
    ],
    [
      makeEdge("e1", "src", "router"),
      makeEdge("e2", "router", "yes_sink", "conditional", { conditionRoute: "pass" }),
      makeEdge("e3", "router", "no_sink", "conditional", { conditionRoute: "fail" }),
    ],
  );

  const plan = compileGraphV2(topo, prefabs);
  const archive = new SlotArchiveStore({ workspaceDir: ws });
  const artifacts = new FileArtifactStore(ws);
  const events: RuntimeEvent[] = [];

  const executors: ExecutorFactoryV2 = {
    async create(nodePlan: CompiledNodePlan): Promise<NodeExecutorV2> {
      return {
        nodeUid: nodePlan.uid,
        async execute(): Promise<NodeResultV2> {
          if (nodePlan.uid === "src") return { content: "go" };
          if (nodePlan.uid === "router") {
            return {
              content: "decided",
              route: "Stage2：自由文本写进了route",
              cost: {
                inputTokens: 100,
                outputTokens: 20,
                cacheReadTokens: 0,
                estimatedUsd: 0.001,
                durationMs: 25,
                model: "stub",
                estimated: true,
              },
            };
          }
          return { content: "sink" };
        },
        async reset() {},
        async refresh() {},
        async dispose() {},
      };
    },
  };

  const rt = new MessageFlowRuntimeV2({
    topology: topo,
    prefabs,
    archive,
    artifacts,
    executors,
    onEvent: (ev) => events.push(ev),
  });
  await rt.run({
    graphId: topo.id,
    branchId: "main",
    target: { mode: "full" },
  });

  const unmatched = events.find((e) => e.type === "node_route_unmatched");
  assert.ok(unmatched, "必须发射 node_route_unmatched 事件");
  assert.equal(unmatched.nodeId, "router");
  assert.equal(unmatched.data?.route, "Stage2：自由文本写进了route");
  assert.deepEqual(unmatched.data?.availableRoutes, ["fail", "pass"]);

  const skippedSinks = events.filter((e) => e.type === "node_skipped" && (e.nodeId === "yes_sink" || e.nodeId === "no_sink"));
  assert.equal(skippedSinks.length, 2);
  for (const ev of skippedSinks) {
    assert.equal(ev.data?.reason, "route_unmatched");
  }

  // P0-3：带 estimated:true 的费用落档前必须发射 cost_usage_missing 告警事件
  const usageMissing = events.find((e) => e.type === "cost_usage_missing");
  assert.ok(usageMissing, "estimated:true 费用必须发射 cost_usage_missing 事件");
  assert.equal(usageMissing.nodeId, "router");
  assert.equal(usageMissing.data?.estimated, true);
});

test("P0-1 Graph 诊断：conditional 边 conditionRoute 不在源节点 routes 白名单内 → 输出 W05 warning", (t) => {
  const ws = tmpDir("calcite-diag-route-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const topo = makeTopology(
    [
      { uid: "src", primitive: "source", prefabId: "builtin:source-task", overrides: {}, lifecycle: "active", execMode: "active" },
      {
        uid: "router",
        primitive: "judge",
        prefabId: "builtin:router",
        overrides: {
          outputContract: { mode: "route", toolName: "judge_decision", routes: ["pass", "fail"] },
        },
        lifecycle: "active",
        execMode: "active",
      },
      { uid: "snk", primitive: "sink", prefabId: "builtin:sink-artifact", overrides: {}, lifecycle: "active", execMode: "active" },
    ],
    [
      makeEdge("e1", "src", "router"),
      makeEdge("e2", "router", "snk", "conditional", { conditionRoute: "typo_route" }),
    ],
  );

  const diags = diagnoseGraphV2(topo, prefabs);
  const hit = diags.find((d) => d.code === "W05_conditional_route_mismatch" && d.edgeId === "e2");
  assert.ok(hit, "不匹配的 conditionRoute 必须触发 W05_conditional_route_mismatch 诊断告警");
  assert.equal(hit.severity, "warning");
});

test("P0-1 & P0-3 PiNodeExecutorV2：自动推导 judge_decision 路由白名单 + 无 usage 时估算费用 estimated:true", async (t) => {
  const ws = tmpDir("calcite-pi-self-audit-");
  t.after(() => rmSync(ws, { recursive: true, force: true }));

  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  const topo = makeTopology(
    [
      { uid: "src", primitive: "source", prefabId: "builtin:source-task", overrides: {}, lifecycle: "active", execMode: "active" },
      {
        uid: "j1",
        primitive: "judge",
        prefabId: "builtin:inspector",
        overrides: {
          // 刻意不写 outputContract.routes，验证自动从 conditionalOutgoing 推导白名单
          outputContract: { mode: "verdict", toolName: "judge_decision" },
        },
        lifecycle: "active",
        execMode: "active",
      },
      { uid: "snk", primitive: "sink", prefabId: "builtin:sink-artifact", overrides: {}, lifecycle: "active", execMode: "active" },
      { uid: "fail_sink", primitive: "sink", prefabId: "builtin:sink-artifact", overrides: {}, lifecycle: "active", execMode: "active" },
    ],
    [
      makeEdge("e1", "src", "j1"),
      makeEdge("e2", "j1", "snk", "conditional", { conditionRoute: "pass" }),
      makeEdge("e3", "j1", "fail_sink", "conditional", { conditionRoute: "fail" }),
    ],
  );

  const plan = compileGraphV2(topo, prefabs);
  const judgeNode = plan.nodes.j1!;

  let capturedArgs: PiSessionCreateArgs | undefined;
  let badRouteResult: { isError?: boolean; content: Array<{ type: string; text?: string }> } | undefined;

  const fakeSession: PiSessionLike = {
    subscribe: () => () => {},
    async prompt() {
      const judgeTool = capturedArgs?.customTools.find((tool) => tool.name === "judge_decision");
      assert.ok(judgeTool, "应注入 judge_decision 工具");
      // 模拟模型误把自由文本填进 route → 必须被拦截拒绝
      badRouteResult = (await judgeTool.execute(
        "call-1",
        { verdict: "PASS", route: "Stage2：自由文本不能当路由键", reason: "测试" },
        undefined,
        undefined,
        {} as never,
      )) as typeof badRouteResult;
      // 再提交合法路由
      await judgeTool.execute(
        "call-2",
        { verdict: "PASS", route: "pass", reason: "合法路由" },
        undefined,
        undefined,
        {} as never,
      );
    },
    async sendUserMessage() {},
    async abort() {},
    dispose() {},
    getLastAssistantText: () => "这是一段真实的中文与英文混合输出，provider 未返回流式 usage。",
    getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }),
    getActiveToolNames: () => capturedArgs?.tools ?? [],
    refreshContext() {},
  };

  const ex = new PiNodeExecutorV2({
    node: judgeNode,
    ctx: { workspaceDir: ws, graphId: topo.id, runId: "run-1", branchId: "main" },
    model: { id: "deepseek-v4-pro", cost: { input: 2, output: 8 } } as never,
    sessionFactory: async (args) => {
      capturedArgs = args;
      return fakeSession;
    },
  });

  const req: NodeRequestV2 = {
    node: judgeNode,
    entry: 1,
    input: "请审查这份详案并给出结构化判定。",
    blackboardSlice: {},
    cwd: ws,
    signal: new AbortController().signal,
  };
  const res = await ex.execute(req);

  assert.equal(badRouteResult?.isError, true, "自由文本 route 必须被自动推导的 conditionalOutgoing 白名单拦截");
  assert.equal(res.verdict, "PASS");
  assert.equal(res.route, "pass");
  assert.ok(res.cost, "无 usage 时绝不能静默丢弃 result.cost");
  assert.equal(res.cost.estimated, true, "必须标记 estimated: true");
  assert.ok(res.cost.inputTokens > 0 && res.cost.outputTokens > 0, "估算 token 必须大于 0");
  assert.ok(res.cost.estimatedUsd > 0, "结合模型单价时估算 USD 必须大于 0");
});

test("P0-2 / P1-4 / P1-5 RunViewProjector：asOfSeq 不滞后于 events、claim ⊆ nodes、rejected 透出 lastVerdict=REJECT", () => {
  const projector = new RunViewProjector();
  const run: RunMetaFile = {
    schemaVersion: 2,
    runId: "run-audit-1",
    graphId: "g1",
    graphVersion: 1,
    branchId: "main",
    goal: { text: "核验", source: "user_supplied" },
    status: "completed",
    budget: { maxUsd: 1 },
    target: { mode: "full" },
    createdAt: 1000,
    endedAt: 2000,
  };
  const events: RuntimeEvent[] = [
    { seq: 1, type: "run_started", timestamp: 1000 },
    { seq: 25, type: "node_rejected", timestamp: 1500, nodeId: "n_judge" },
    { seq: 30, type: "run_ended", timestamp: 2000, data: { status: "completed" } },
  ];
  const slots: SlotEntryRecord[] = [
    {
      runId: "run-audit-1",
      branchId: "main",
      nodeUid: "n_task",
      entry: 1,
      timestamp: 1001,
      status: "completed",
      inputsByEdge: {},
      blackboardReadVersions: {},
      inputHash: "h1",
      configHash: "c1",
      output: { content: "任务说明" },
      toolTraceIds: [],
      artifactRefs: [],
      assurance: "recorded",
    },
    {
      runId: "run-audit-1",
      branchId: "main",
      nodeUid: "n_judge",
      entry: 1,
      timestamp: 1500,
      status: "rejected",
      inputsByEdge: {},
      blackboardReadVersions: {},
      inputHash: "h2",
      configHash: "c2",
      output: { content: "存在缺口", verdict: "REJECT", reason: "缺单测" },
      toolTraceIds: [],
      artifactRefs: [],
      assurance: "recorded",
    },
  ];

  // 刻意传一个陈旧的 lastSeq=18（小于 events 末行 seq=30）
  const view = projector.project({
    run,
    events,
    traces: [],
    slots,
    lastSeq: 18,
  });

  assert.equal(view.asOfSeq, 30, "非时间旅行下 asOfSeq 不得小于 max(events.seq)");

  const nodeIds = new Set(view.nodes.map((n) => n.nodeUid));
  for (const item of view.claim) {
    assert.ok(nodeIds.has(item.nodeUid), `claim 中的节点 ${item.nodeUid} 必须出现在 nodes 中`);
  }

  const judgeNode = view.nodes.find((n) => n.nodeUid === "n_judge");
  assert.ok(judgeNode);
  assert.equal(judgeNode.lastVerdict, "REJECT", "被拒节点必须在 RunView.nodes 中透出 lastVerdict=REJECT");
});
