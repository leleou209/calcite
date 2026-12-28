/**
 * RT-1 单元测试与 Daemon 集成测试：
 * 1. mapMode 并发分支隔离（map_<itemKey>）与真实 parentRunId / 预算 / rootGraphId / 工具留痕链路；
 * 2. mapMode 单项内容哈希缓存（memoizeItems）+ retryFailedItemsOnly 零费用局部重跑 + 附件缺失防脏复放 + onItemError="continue"；
 * 3. NodeConfig.fanout 真实有界并发扇出执行 + 预算上限拦截 + 失败重跑缓存复用 + 消除 fanout_not_implemented_v2；
 * 4. FlowLoop.executionMode="parallel_map" 真实并发循环体执行（含外部静态入边保护、附件汇聚、缓存局部重跑与 onItemError="continue"）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutorFactoryV2,
  GraphOp,
  GraphTopologyDef,
  MediaAttachment,
  NodeInstanceDef,
  PortDef,
  RuntimeEvent,
} from "@calcite/contract";
import { SlotArchiveStore } from "@calcite/archive";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  compileGraphV2,
  createEmptyChamber,
} from "@calcite/graph";
import { FlowLoopExecutor, SubgraphNodeExecutor } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

function mkTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitForRunDone(
  daemon: CalciteDaemon,
  runId: string,
  timeoutMs = 15_000,
): Promise<Awaited<ReturnType<CalciteDaemon["controller"]["view"]>>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await daemon.controller.view(runId);
    if (
      view.status === "completed" ||
      view.status === "failed" ||
      view.status === "blocked" ||
      view.status === "cancelled"
    ) {
      return view;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待运行 ${runId} 完成超时`);
}

function makeMapChamberInstance(
  uid: string,
  opts: {
    maxConcurrency: number;
    onItemError?: "fail_fast" | "collect_partial" | "continue";
    inputs: PortDef[];
    outputs: PortDef[];
    buildInline: (inlineGraph: ReturnType<typeof createEmptyChamber>["inlineGraph"]) => void;
  },
): NodeInstanceDef {
  const bundle = createEmptyChamber({
    id: `${uid}_inline`,
    name: uid,
    inputs: opts.inputs,
    outputs: opts.outputs,
  });
  opts.buildInline(bundle.inlineGraph);
  return {
    uid,
    prefabId: "builtin:chamber",
    primitive: "subgraph",
    overrides: {
      label: uid,
      ports: bundle.ports,
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        mapMode: {
          enabled: true,
          maxConcurrency: opts.maxConcurrency,
          onItemError: opts.onItemError ?? "fail_fast",
          memoizeItems: true,
          retryFailedItemsOnly: true,
        },
        inlineGraph: bundle.inlineGraph,
        inlineLayout: bundle.inlineLayout,
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
}

test("RT-1(1)：Daemon mapMode 并发项使用隔离 childBranchId，且完整保留真实 parentRunId / 预算 / 工具留痕", async () => {
  const ws = mkTempDir("calcite-rt1-daemon-map-");
  let active = 0;
  let maxConcurrentSeen = 0;
  const seenBranches = new Map<string, string>();

  const mockExecutors: ExecutorFactoryV2 = {
    create: async (node, ctx) => ({
      nodeUid: node.uid,
      execute: async (req) => {
        if (node.uid === "inner_worker") {
          active += 1;
          maxConcurrentSeen = Math.max(maxConcurrentSeen, active);
          seenBranches.set(req.input, ctx.branchId);
          req.hooks?.onToolTrace?.({
            traceId: `tr-${req.input}`,
            runId: ctx.runId,
            nodeUid: node.uid,
            entry: req.entry,
            toolName: "mock_render",
            args: { scene: req.input },
            status: "ok",
            result: `ok:${req.input}`,
            startedAt: Date.now(),
            endedAt: Date.now(),
          });
          await new Promise((r) => setTimeout(r, 35));
          active -= 1;
          return {
            content: `rendered:${req.input}@${ctx.branchId}`,
            cost: {
              inputTokens: 10,
              outputTokens: 5,
              cacheReadTokens: 0,
              estimatedUsd: 0.01,
              durationMs: 35,
              model: "mock",
            },
          };
        }
        return { content: req.input };
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "rt1-daemon-token",
    executorFactory: mockExecutors,
    modelService: null,
  });

  try {
    daemon.controller.createGraph({ graphId: "g_rt1_map", name: "RT1 Map Chamber" });
    const chamberNode = makeMapChamberInstance("ch_scenes", {
      maxConcurrency: 3,
      inputs: [{ id: "in", label: "分镜", dataType: "any" }],
      outputs: [{ id: "out", label: "成品", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.inner_worker = {
          uid: "inner_worker",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "分镜处理" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          ce1: { id: "ce1", from: CHAMBER_INPUT_BUS_UID, fromPort: "in", to: "inner_worker", toPort: "in", kind: "required", enabled: true },
          ce2: { id: "ce2", from: "inner_worker", to: CHAMBER_OUTPUT_BUS_UID, toPort: "out", kind: "required", enabled: true },
        };
      },
    });

    const ops: GraphOp[] = [
      {
        op: "instantiate_prefab",
        uid: "src",
        prefabId: "builtin:source-task",
        overrides: {
          source: {
            active: true,
            mode: "text",
            defaultContent: JSON.stringify(["scene-1", "scene-2", "scene-3", "scene-4"]),
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "ch_scenes",
        prefabId: "builtin:chamber",
        overrides: chamberNode.overrides,
      },
      {
        op: "instantiate_prefab",
        uid: "sink",
        prefabId: "builtin:sink-artifact",
        overrides: { sink: { writeFile: false, outputPath: "" } },
      },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "ch_scenes", toPort: "in", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "ch_scenes", to: "sink", kind: "required", enabled: true } },
    ];
    await daemon.controller.graphApply({
      graphId: "g_rt1_map",
      baseVersion: 1,
      idempotencyKey: "init-g-rt1-map",
      ops,
    });

    const started = await daemon.controller.start({
      graphId: "g_rt1_map",
      target: { mode: "full" },
      budget: { maxUsd: 2.5 },
    });
    const view = await waitForRunDone(daemon, started.runId);
    assert.equal(view.status, "completed");
    assert.ok(maxConcurrentSeen >= 2, `mapMode 应真实并发执行（maxConcurrentSeen=${maxConcurrentSeen}）`);
    assert.ok(maxConcurrentSeen <= 3, `并发度不得超过 maxConcurrency=3（实际=${maxConcurrentSeen}）`);

    // 4 个并发项必须各自落在独立的 map_<itemKey> 隔离分支，零槽位竞态
    assert.equal(seenBranches.size, 4);
    const uniqueBranches = new Set(seenBranches.values());
    assert.equal(uniqueBranches.size, 4, `4 个不同项必须拥有 4 个不同隔离分支：${JSON.stringify([...seenBranches])}`);
    for (const branch of uniqueBranches) {
      assert.match(branch, /^map_[0-9a-f]{16}$/);
    }

    // 校验所有子运行的 parentRun.runId 指向真实父 runId（而非 __map_idx）、rootGraphId 与预算均正确继承
    const allRuns = daemon.controller.runList() as Array<{
      runId: string;
      branchId?: string;
      rootGraphId?: string;
      parentRun?: { runId: string; nodeUid: string };
    }>;
    const childRuns = allRuns.filter((r) => r.parentRun?.nodeUid === "ch_scenes");
    assert.equal(childRuns.length, 4, "应产生 4 条子运行记录");
    for (const child of childRuns) {
      assert.equal(child.parentRun?.runId, started.runId, "parentRun.runId 必须是真实父 runId");
      assert.equal(child.rootGraphId, "g_rt1_map", "rootGraphId 必须从真实父 run 继承");
      assert.match(child.branchId ?? "", /^map_[0-9a-f]{16}$/);
    }

    // 工具留痕应经真实 parentRunId 转发回父 Run
    const parentTraces = daemon.controller.tools(started.runId);
    assert.ok(
      parentTraces.length >= 4,
      `子运行工具留痕应转发至真实父运行（实际收到 ${parentTraces.length} 条）`,
    );
  } finally {
    await daemon.close("rt1-test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("RT-1(2)：mapMode 单项内容哈希缓存 + retryFailedItemsOnly 零费用局部重跑 + 缺失附件自动失效 + continue 策略", async () => {
  const ws = mkTempDir("calcite-rt1-memo-");
  try {
    mkdirSync(join(ws, "outputs"), { recursive: true });
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const topo: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-memo",
      name: "g-memo",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        ch: {
          uid: "ch",
          prefabId: "builtin:chamber",
          primitive: "subgraph",
          overrides: {
            subgraph: {
              mode: "chamber",
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              mapMode: {
                enabled: true,
                maxConcurrency: 1,
                onItemError: "fail_fast",
                memoizeItems: true,
                retryFailedItemsOnly: true,
              },
              inlineGraph: {
                schemaVersion: 2,
                id: "ch_inline",
                name: "ch_inline",
                profileTags: [],
                version: 1,
                maxLoopCount: 2,
                blackboard: {},
                nodes: {},
                edges: {},
              },
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {},
    };
    const plan = compileGraphV2(topo, prefabs).nodes.ch!;

    let failScene3 = true;
    const callCounts = new Map<string, number>();
    const exec = new SubgraphNodeExecutor(
      plan,
      { workspaceDir: ws, graphId: "g-memo", runId: "r-parent", branchId: "main" },
      {
        runSubgraph: async (req) => {
          assert.equal(req.parentRunId, "r-parent");
          assert.equal(req.runId, "r-parent");
          assert.match(req.childBranchId ?? "", /^map_[0-9a-f]{16}$/);
          const key = req.input;
          callCounts.set(key, (callCounts.get(key) ?? 0) + 1);
          if (key === "scene-3" && failScene3) {
            return { output: "", outputs: {} as Record<string, string>, error: "HTTP 429 rate limited" };
          }
          const imgRel = `outputs/${key}.png`;
          writeFileSync(join(ws, imgRel), Buffer.from(`png:${key}`));
          const att: MediaAttachment = { id: `att-${key}`, kind: "image", uri: imgRel, mimeType: "image/png" };
          return {
            output: `ok:${key}`,
            outputs: { out: `ok:${key}` } as Record<string, string>,
            attachments: [att],
            cost: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, estimatedUsd: 0.05, durationMs: 5, model: "m" },
          };
        },
      },
    );

    const payload = JSON.stringify(["scene-1", "scene-2", "scene-3", "scene-4"]);

    // 第 1 次运行：scene-1 & scene-2 成功并落盘单项缓存，scene-3 报 429 触发 fail_fast
    const r1 = await exec.execute({ node: plan, input: payload, entry: 1, cwd: ws, blackboardSlice: {} });
    assert.match(r1.error ?? "", /429/);
    assert.equal(callCounts.get("scene-1"), 1);
    assert.equal(callCounts.get("scene-2"), 1);
    assert.equal(callCounts.get("scene-3"), 1);
    assert.equal(callCounts.get("scene-4"), undefined, "fail_fast 下 scene-4 不应启动");

    // 第 2 次重试：修复 429 后仅运行 scene-3 & scene-4，scene-1 & scene-2 零费用命中缓存
    failScene3 = false;
    const r2 = await exec.execute({ node: plan, input: payload, entry: 2, cwd: ws, blackboardSlice: {} });
    assert.equal(r2.error, undefined);
    assert.equal(callCounts.get("scene-1"), 1, "scene-1 必须命中缓存不得重跑");
    assert.equal(callCounts.get("scene-2"), 1, "scene-2 必须命中缓存不得重跑");
    assert.equal(callCounts.get("scene-3"), 2, "scene-3 上次失败必须重跑");
    assert.equal(callCounts.get("scene-4"), 1, "scene-4 首次运行");
    assert.equal(r2.signalMeta?.cacheHits, 2);
    assert.equal(r2.signalMeta?.executedCount, 2);
    assert.equal(r2.attachments?.length, 4, "缓存命中项的附件必须完整保留");
    assert.equal(r2.cost?.estimatedUsd, 0.1, "仅计入新执行的 2 项成本（2 * 0.05），缓存命中零成本");

    const manifest = JSON.parse(r2.portOutputs?.manifest?.content ?? "[]") as Array<{ cached?: boolean }>;
    assert.deepEqual(manifest.map((m) => m.cached), [true, true, false, false]);

    // 删掉 scene-1 磁盘附件后重跑 → 自动识别磁盘缺失并诚实重跑 scene-1
    rmSync(join(ws, "outputs/scene-1.png"));
    const r3 = await exec.execute({ node: plan, input: payload, entry: 3, cwd: ws, blackboardSlice: {} });
    assert.equal(r3.error, undefined);
    assert.equal(callCounts.get("scene-1"), 2, "磁盘附件缺失时不得返回脏缓存，必须重新生成");
    assert.equal(r3.signalMeta?.cacheHits, 3);
    assert.equal(existsSync(join(ws, "outputs/scene-1.png")), true);

    // 验证 onItemError: "continue" 在单项报错时保留全部其余成功项
    const continuePlan = structuredClone(plan);
    continuePlan.config.subgraph!.mapMode!.onItemError = "continue";
    continuePlan.config.subgraph!.mapMode!.memoizeItems = false;
    const execCont = new SubgraphNodeExecutor(
      continuePlan,
      { workspaceDir: ws, graphId: "g-memo", runId: "r-cont", branchId: "main" },
      {
        runSubgraph: async (req) => {
          if (req.input === "bad") return { output: "", outputs: {}, error: "boom" };
          return { output: `good:${req.input}`, outputs: {} };
        },
      },
    );
    const rCont = await execCont.execute({
      node: continuePlan,
      input: JSON.stringify(["a", "bad", "b"]),
      entry: 1,
      cwd: ws,
      blackboardSlice: {},
    });
    assert.equal(rCont.error, undefined);
    const parsedCont = JSON.parse(rCont.content) as unknown[];
    assert.equal(parsedCont[0], "good:a");
    assert.equal((parsedCont[1] as { error?: string }).error, "boom");
    assert.equal(parsedCont[2], "good:b");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("RT-1(3)：NodeConfig.fanout 真实有界并发扇出执行 + 预算上限拦截 + 失败缓存局部重跑", async () => {
  const ws = mkTempDir("calcite-rt1-fanout-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-fanout-real",
      name: "g-fanout-real",
      profileTags: [],
      version: 1,
      maxLoopCount: 3,
      blackboard: {},
      nodes: {
        src: {
          uid: "src",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: { source: { active: true, supply: "infinite", defaultContent: "split 4 subtasks" } },
          lifecycle: "active",
          execMode: "active",
        },
        planner: {
          uid: "planner",
          prefabId: "builtin:planner",
          primitive: "worker",
          overrides: {
            fanout: {
              workerPrefabId: "builtin:engineer",
              parallel: true,
              maxConcurrency: 2,
              onItemError: "fail_fast",
              memoizeItems: true,
              retryFailedItemsOnly: true,
              join: "json",
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        sink: {
          uid: "sink",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: { sink: { writeFile: false, outputPath: "" } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e1: { id: "e1", from: "src", to: "planner", kind: "required", enabled: true },
        e2: { id: "e2", from: "planner", to: "sink", kind: "required", enabled: true },
      },
    };

    let active = 0;
    let maxActive = 0;
    let failTask3 = true;
    const workerCalls = new Map<string, number>();

    const factory: ExecutorFactoryV2 = {
      create: async (node) => ({
        nodeUid: node.uid,
        execute: async (req) => {
          if (node.uid === "planner") {
            return {
              content: "plan submitted",
              plan: ["t1", "t2", "t3", "t4"],
              cost: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, estimatedUsd: 0.01, durationMs: 2, model: "p" },
            };
          }
          active += 1;
          maxActive = Math.max(maxActive, active);
          workerCalls.set(req.input, (workerCalls.get(req.input) ?? 0) + 1);
          await new Promise((r) => setTimeout(r, 25));
          active -= 1;
          if (req.input === "t3" && failTask3) {
            return { content: "", error: "worker_transient_failure" };
          }
          return {
            content: `done:${req.input}`,
            cost: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, estimatedUsd: 0.02, durationMs: 25, model: "w" },
          };
        },
        reset: async () => {},
        refresh: () => {},
        dispose: () => {},
      }),
    };

    // 第 1 次运行：t3 失败触发 fail_fast（t1/t2 已写入 fanout-memo），且绝无 fanout_not_implemented_v2 事件
    const events1: RuntimeEvent[] = [];
    const rt1 = new MessageFlowRuntimeV2({
      topology,
      prefabs,
      archive,
      executors: factory,
      onEvent: (e) => events1.push(e),
    });
    const rep1 = await rt1.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(rep1.status, "failed");
    assert.equal(events1.some((e) => e.type === "fanout_not_implemented_v2"), false, "有效 fanout 不应再发出未实现告警");
    assert.ok(events1.some((e) => e.type === "fanout_expanded"));

    // 第 2 次重试：修复 t3 后 t1/t2 零费用命中缓存，全部 4 项聚合交付给 sink（而非原始 task list）
    failTask3 = false;
    const rt2 = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
    const rep2 = await rt2.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(rep2.status, "completed");
    assert.deepEqual(JSON.parse(rep2.outputs.sink ?? "[]"), ["done:t1", "done:t2", "done:t3", "done:t4"]);
    assert.equal(workerCalls.get("t1"), 1, "t1 应从 fanout-memo 零费用复用");
    assert.equal(workerCalls.get("t2"), 1, "t2 应从 fanout-memo 零费用复用");
    assert.ok(maxActive <= 2, `并发度必须受 maxConcurrency=2 约束（实际=${maxActive}）`);

    // 验证预算拦截：maxUsd 仅够 1 项时后续 fanout worker 被预算拦截
    const budgetTopo = structuredClone(topology);
    budgetTopo.id = "g-fanout-budget";
    budgetTopo.nodes.planner!.overrides.fanout!.memoizeItems = false;
    budgetTopo.nodes.planner!.overrides.fanout!.maxConcurrency = 1;
    const rt3 = new MessageFlowRuntimeV2({ topology: budgetTopo, prefabs, archive, executors: factory });
    const rep3 = await rt3.run({
      graphId: budgetTopo.id,
      branchId: "main",
      target: { mode: "full" },
      budget: { maxUsd: 0.015 },
    });
    assert.equal(rep3.status, "failed");
    assert.ok(
      rep3.events.some((e) => e.type === "node_failed" && String(e.data?.error ?? "").includes("budget_exceeded")),
      "超出预算上限时应触发 budget_exceeded 终止剩余扇出项",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("RT-1(4)：FlowLoop executionMode='parallel_map' 真实并发执行循环体 + 外部静态入边保护 + 附件汇聚 + 缓存重跑", async () => {
  const ws = mkTempDir("calcite-rt1-flowloop-pmap-");
  try {
    mkdirSync(join(ws, "frames"), { recursive: true });
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const archive = new SlotArchiveStore({ workspaceDir: ws });
    const topology: GraphTopologyDef = {
      schemaVersion: 2,
      id: "g-pmap-loop",
      name: "g-pmap-loop",
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {
        src_list: {
          uid: "src_list",
          prefabId: "builtin:source-task",
          primitive: "source",
          overrides: {
            source: {
              active: true,
              supply: "infinite",
              defaultContent: JSON.stringify({ scenes: ["shotA", "shotB", "shotC", "shotD"] }),
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        src_style: {
          uid: "src_style",
          prefabId: "builtin:source-text",
          primitive: "source",
          overrides: {
            source: { active: true, supply: "infinite", defaultContent: "35mm-film" },
          },
          lifecycle: "active",
          execMode: "active",
        },
        driver: {
          uid: "driver",
          prefabId: "builtin:loop-driver",
          primitive: "script",
          overrides: {
            flowLoop: {
              role: "driver",
              mode: "for_each",
              executionMode: "parallel_map",
              maxConcurrency: 3,
              onItemError: "fail_fast",
              inputJsonPath: "scenes",
              memoizeItems: true,
              retryFailedItemsOnly: true,
              maxIterations: 20,
              collectMode: "array_json",
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        worker: {
          uid: "worker",
          prefabId: "builtin:media-image",
          primitive: "worker",
          overrides: {
            ports: {
              inputs: [
                { id: "prompt", label: "提示词", dataType: "text", role: "required" },
                { id: "style", label: "风格", dataType: "text", role: "required" },
              ],
              outputs: [{ id: "images", label: "图像", dataType: "image", role: "normal" }],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        collect_step: {
          uid: "collect_step",
          prefabId: "builtin:bundle-pack",
          primitive: "script",
          overrides: {
            bundleOps: { mode: "pack", packStrategy: "packet" },
          },
          lifecycle: "active",
          execMode: "active",
        },
        sink: {
          uid: "sink",
          prefabId: "builtin:sink-artifact",
          primitive: "sink",
          overrides: { sink: { writeFile: false, outputPath: "" } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      edges: {
        e_in: { id: "e_in", from: "src_list", to: "driver", toPort: "in", kind: "required", enabled: true },
        e_style: { id: "e_style", from: "src_style", to: "worker", toPort: "style", kind: "required", enabled: true },
        e_body: { id: "e_body", from: "driver", fromPort: "body", to: "worker", toPort: "prompt", kind: "conditional", conditionRoute: "body", enabled: true },
        e_pack: { id: "e_pack", from: "worker", fromPort: "images", to: "collect_step", toPort: "item_1", kind: "required", enabled: true },
        e_ret: { id: "e_ret", from: "collect_step", fromPort: "bundle", to: "driver", toPort: "loop_back", kind: "return", enabled: true, returnPolicy: { resetMode: "cold", maxIterations: 20 } },
        e_done: { id: "e_done", from: "driver", fromPort: "done", to: "sink", kind: "conditional", conditionRoute: "done", enabled: true },
      },
    };

    let active = 0;
    let maxActive = 0;
    let failShotC = true;
    const workerExecCount = new Map<string, number>();

    const factory: ExecutorFactoryV2 = {
      create: async (node) => {
        if (node.uid === "driver") return new FlowLoopExecutor(node);
        if (node.uid === "collect_step") {
          return {
            nodeUid: node.uid,
            execute: async (req) => ({
              content: req.input,
              ...(req.attachments && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
              portOutputs: {
                bundle: {
                  content: req.input,
                  ...(req.attachments && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
                  dataType: "bundle",
                },
              },
            }),
            reset: async () => {},
            refresh: () => {},
            dispose: () => {},
          };
        }
        return {
          nodeUid: node.uid,
          execute: async (req) => {
            const prompt = req.portInputs?.prompt?.[0]?.content ?? req.input;
            const style = req.portInputs?.style?.[0]?.content ?? "";
            active += 1;
            maxActive = Math.max(maxActive, active);
            workerExecCount.set(prompt, (workerExecCount.get(prompt) ?? 0) + 1);
            await new Promise((r) => setTimeout(r, 35));
            active -= 1;
            if (prompt === "shotC" && failShotC) {
              return { content: "", error: "render_timeout" };
            }
            const imgRel = `frames/${prompt}.png`;
            writeFileSync(join(ws, imgRel), Buffer.from(`img:${prompt}:${style}`));
            const att: MediaAttachment = { id: `img-${prompt}`, kind: "image", uri: imgRel, mimeType: "image/png" };
            return {
              content: `${prompt}|${style}`,
              attachments: [att],
              portOutputs: { images: { content: `${prompt}|${style}`, attachments: [att], dataType: "image" } },
            };
          },
          reset: async () => {},
          refresh: () => {},
          dispose: () => {},
        };
      },
    };

    // 第 1 次运行：shotC 失败，但并发池已运行 >=2 且 shotA/shotB 成功落盘缓存
    const rt1 = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
    const rep1 = await rt1.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(rep1.status, "failed");
    assert.ok(maxActive >= 2, `parallel_map 应真实并发（maxActive=${maxActive}）`);
    assert.ok(maxActive <= 3, `并发度不得超过 maxConcurrency=3（实际=${maxActive}）`);

    // 第 2 次重试：修复 shotC，已成功缓存项不再重跑，最终 sink 拿到 4 项结果与外部 style 风格
    failShotC = false;
    const beforeShotA = workerExecCount.get("shotA") ?? 0;
    const rt2 = new MessageFlowRuntimeV2({ topology, prefabs, archive, executors: factory });
    const rep2 = await rt2.run({ graphId: topology.id, branchId: "main", target: { mode: "full" } });
    assert.equal(rep2.status, "completed");
    assert.equal(workerExecCount.get("shotA"), beforeShotA, "已成功的 shotA 重试时应零费用命中 map-memo");
    assert.deepEqual(JSON.parse(rep2.outputs.sink ?? "[]"), [
      "shotA|35mm-film",
      "shotB|35mm-film",
      "shotC|35mm-film",
      "shotD|35mm-film",
    ]);

    const sinkSlot = archive.listEntries(topology.id, "main", "sink");
    const latestSink = sinkSlot[sinkSlot.length - 1];
    assert.equal(latestSink?.output.attachments?.length, 4, "4 路并行产出的附件必须完整汇聚到 sink");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
