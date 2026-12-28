/**
 * 用户实机反馈五项后端改进集成测试：
 * ① browse_directory 默认 depth=1 + depth/parentPath 层级标注与分层排序
 * ② inspect_tool_traces & run.view.toolTraces 聚合子室/子图工具留痕（含冷启动读盘恢复）
 * ③ inspect_acceptance / compare_acceptance 显式 verdict: "no_criteria" / "not_run" / "passed"
 * ④ inspect_slot_entries 支持整次运行全节点产出汇总（含子室内部节点 + 跨图 404 隔离）
 * ⑦ RunKind 一等分类（"production" | "trial" | "chamber_test"）透传 run.list / run.view / 磁盘恢复
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyRunKind,
  type ExecutorFactoryV2,
  type GraphOp,
  type NodeInstanceDef,
  type PortDef,
} from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  createEmptyChamber,
  GraphPackageStore,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  buildAssistantTools,
  InMemoryProposalSink,
  summarizeToolResult,
} from "@calcite/copilot";
import {
  createAssistantInspectPorts,
  createCalciteDaemon,
  createWorkspaceFileReaders,
  MountRegistry,
  type CalciteDaemon,
} from "@calcite/daemon";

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

function wrapToolPayload(payload: unknown): { content: { type: "text"; text: string }[]; details: {} } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details: {} };
}

function makeChamberInstance(
  uid: string,
  opts: {
    label?: string;
    inputs: PortDef[];
    outputs: PortDef[];
    buildInline: (inlineGraph: ReturnType<typeof createEmptyChamber>["inlineGraph"]) => void;
  },
): NodeInstanceDef {
  const bundle = createEmptyChamber({
    id: `${uid}_inline`,
    name: opts.label ?? uid,
    inputs: opts.inputs,
    outputs: opts.outputs,
  });
  opts.buildInline(bundle.inlineGraph);
  return {
    uid,
    prefabId: "builtin:chamber",
    primitive: "subgraph",
    overrides: {
      label: opts.label ?? uid,
      ports: bundle.ports,
      subgraph: {
        mode: "chamber",
        targetGraphId: "",
        inputMap: {},
        outputMap: {},
        inlineGraph: bundle.inlineGraph,
        inlineLayout: bundle.inlineLayout,
      },
    },
    lifecycle: "active",
    execMode: "active",
  };
}

test("Item ① browse_directory 默认 depth=1 仅返回直接子项，depth=2 标注 depth/parentPath 且按层级排序", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-fb-browse-ws-"));
  const ext = mkdtempSync(join(tmpdir(), "calcite-fb-browse-ext-"));
  try {
    mkdirSync(join(ext, "alpha", "nested"), { recursive: true });
    mkdirSync(join(ext, "beta"), { recursive: true });
    writeFileSync(join(ext, "index.ts"), "export const root = true;\n", "utf8");
    writeFileSync(join(ext, "alpha", "index.ts"), "export const a = true;\n", "utf8");
    writeFileSync(join(ext, "alpha", "nested", "deep.ts"), "export const d = true;\n", "utf8");
    writeFileSync(join(ext, "beta", "index.ts"), "export const b = true;\n", "utf8");

    const mounts = new MountRegistry(ws);
    mounts.add({ alias: "repo", path: ext, kind: "repo" });
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();

    const inspect = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: {} as never,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers: createWorkspaceFileReaders({ mounts }),
    });
    const tools = buildAssistantTools({
      graphId: "g1",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect,
    });
    const browse = tools.find((t) => t.name === "browse_directory")!;
    assert.ok(browse, "应包含 browse_directory 工具");

    // 1. 不传 depth：默认 depth=1，绝不混入同名子文件 index.ts
    const res1 = await browse.execute("c1", { alias: "repo" } as never, undefined as never, undefined as never, undefined as never);
    const tree1 = JSON.parse((res1.content[0] as { text: string }).text) as {
      alias: string;
      subPath: string;
      depth: number;
      entries: Array<{ name: string; relativePath: string; kind: string; depth?: number; parentPath?: string }>;
    };
    assert.equal(tree1.depth, 1);
    assert.deepEqual(
      tree1.entries.map((e) => e.relativePath),
      ["alpha", "beta", "index.ts"],
      "默认 depth=1 应只返回直接子项，且目录在前、文件在后",
    );
    for (const entry of tree1.entries) {
      assert.equal(entry.depth, 1);
      assert.equal(entry.parentPath, "");
    }

    // 2. 传 depth=2：返回 depth=1 与 depth=2，分层排序，且同名 index.ts 靠 depth & parentPath 区分
    const res2 = await browse.execute("c2", { alias: "repo", depth: 2 } as never, undefined as never, undefined as never, undefined as never);
    const tree2 = JSON.parse((res2.content[0] as { text: string }).text) as typeof tree1;
    assert.equal(tree2.depth, 2);
    assert.deepEqual(
      tree2.entries.map((e) => `${e.depth}:${e.kind}:${e.relativePath}`),
      [
        "1:dir:alpha",
        "1:dir:beta",
        "1:file:index.ts",
        "2:dir:alpha/nested",
        "2:file:alpha/index.ts",
        "2:file:beta/index.ts",
      ],
    );
    const alphaIdx = tree2.entries.find((e) => e.relativePath === "alpha/index.ts");
    const betaIdx = tree2.entries.find((e) => e.relativePath === "beta/index.ts");
    assert.equal(alphaIdx?.depth, 2);
    assert.equal(alphaIdx?.parentPath, "alpha");
    assert.equal(betaIdx?.depth, 2);
    assert.equal(betaIdx?.parentPath, "beta");
    assert.equal(
      tree2.entries.some((e) => e.relativePath.endsWith("deep.ts")),
      false,
      "depth=2 不应下钻到第 3 层",
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  }
});

test("Item ② + ④ + ⑦ 室节点工具留痕聚合（含重启读盘）/ 整次运行节点产出汇总 / RunKind 分类", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-fb-chamber-"));
  let traceSeq = 1;

  const mockExecutors: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async (req) => {
        if (node.uid === "outer_worker") {
          const ts = Date.now();
          await req.hooks?.onToolTrace?.({
            traceId: `tr-outer-${traceSeq++}`,
            runId: "outer",
            nodeUid: node.uid,
            entry: req.entry,
            toolName: "read",
            startedAt: ts,
            endedAt: ts + 5,
            durationMs: 5,
            args: { path: "README.md" },
            result: { ok: true },
            status: "ok",
          });
          return {
            content: `OUTER_PROCESSED(${req.input})`,
            cost: {
              inputTokens: 50,
              outputTokens: 20,
              cacheReadTokens: 0,
              estimatedUsd: 0.005,
              durationMs: 10,
              model: "mock-m",
            },
          };
        }
        if (node.uid === "inner_worker") {
          const ts = Date.now() + 20;
          await req.hooks?.onToolTrace?.({
            traceId: `tr-inner-${traceSeq++}`,
            runId: "inner",
            nodeUid: node.uid,
            entry: req.entry,
            toolName: "grep",
            startedAt: ts,
            endedAt: ts + 8,
            durationMs: 8,
            args: { pattern: "TODO" },
            result: { hits: 2 },
            status: "ok",
          });
          return {
            content: `INNER_RESULT(${req.input})`,
            cost: {
              inputTokens: 60,
              outputTokens: 25,
              cacheReadTokens: 0,
              estimatedUsd: 0.01,
              durationMs: 15,
              model: "mock-m",
            },
          };
        }
        return { content: `ECHO(${req.input})` };
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "fb-test-token",
    executorFactory: mockExecutors,
    modelService: null,
  });

  let parentRunId = "";
  let singleTrialRunId = "";
  let assistantTrialRunId = "";
  let chamberTestRunId = "";

  try {
    daemon.controller.createGraph({ graphId: "g_main", name: "Main Feedback Graph" });
    daemon.controller.createGraph({ graphId: "g_other", name: "Other Graph" });

    const chipNode = makeChamberInstance("chip_work", {
      label: "加工室",
      inputs: [{ id: "in_text", label: "输入文本", dataType: "text" }],
      outputs: [{ id: "out_text", label: "输出文本", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.inner_worker = {
          uid: "inner_worker",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "室内研究员" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e_in: {
            id: "e_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in_text",
            to: "inner_worker",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e_out: {
            id: "e_out",
            from: "inner_worker",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out_text",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    const ops: GraphOp[] = [
      {
        op: "instantiate_prefab",
        uid: "src",
        prefabId: "builtin:source-text",
        overrides: { label: "需求源", source: { active: true, mode: "text", defaultContent: "HELLO" } },
      },
      {
        op: "instantiate_prefab",
        uid: "outer_worker",
        prefabId: "builtin:reader",
        overrides: { label: "外层预研" },
      },
      {
        op: "instantiate_prefab",
        uid: "chip_work",
        prefabId: "builtin:chamber",
        overrides: chipNode.overrides,
      },
      {
        op: "instantiate_prefab",
        uid: "sink",
        prefabId: "builtin:sink-preview",
        overrides: { label: "最终交付", sink: { writeFile: false, outputPath: "", format: "raw" } },
      },
      { op: "add_edge", edge: { id: "e1", from: "src", to: "outer_worker", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e2", from: "outer_worker", to: "chip_work", toPort: "in_text", kind: "required", enabled: true } },
      { op: "add_edge", edge: { id: "e3", from: "chip_work", fromPort: "out_text", to: "sink", kind: "required", enabled: true } },
    ];

    await daemon.controller.graphApply({
      graphId: "g_main",
      baseVersion: 1,
      idempotencyKey: "init-g-main",
      ops,
    });

    // 1. 正式运行（production）：含室节点 + 内部工具调用
    parentRunId = (await daemon.controller.start({ graphId: "g_main", goal: "正式运行" })).runId;
    const parentView = await waitForRunDone(daemon, parentRunId);
    assert.equal(parentView.status, "completed");

    // Item ②：controller.tools 与 view.toolTraces 必须同时含外层 + 室内部工具留痕，且按 id 去重
    const liveTraces = daemon.controller.tools(parentRunId);
    assert.equal(liveTraces.length, 2, `期望聚合 2 条工具留痕，实际 ${JSON.stringify(liveTraces)}`);
    const innerTrace = liveTraces.find((t) => t.nodeUid === "inner_worker" && t.tool === "grep");
    const outerTrace = liveTraces.find((t) => t.nodeUid === "outer_worker" && t.tool === "read");
    assert.ok(outerTrace, "必须包含外层节点工具留痕");
    assert.ok(innerTrace, "必须包含室内部节点工具留痕");
    assert.ok(innerTrace.subRunId, "室内部工具留痕应标注 subRunId");
    assert.equal(innerTrace.parentNodeUid, "chip_work", "室内部工具留痕应标注 parentNodeUid");

    assert.equal(parentView.toolTraces.length, 2, "run.view.toolTraces 必须保留子室工具留痕");
    assert.ok(
      parentView.toolTraces.some((t) => t.nodeUid === "inner_worker" && t.tool === "grep"),
      "run.view.toolTraces 应含 inner_worker 的 grep 留痕",
    );

    // Item ④：inspect_slot_entries({ runId }) 汇总外层 + 内部室节点产出
    const mounts = new MountRegistry(ws);
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const inspectPorts = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: daemon.controller,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers: createWorkspaceFileReaders({ mounts }),
    });
    const tools = buildAssistantTools({
      graphId: "g_main",
      store,
      prefabs,
      sink: new InMemoryProposalSink(),
      inspect: inspectPorts,
    });
    const slotTool = tools.find((t) => t.name === "inspect_slot_entries")!;

    // 两者都省略时报错
    const emptyErr = await slotTool.execute("s0", {} as never, undefined as never, undefined as never, undefined as never);
    assert.match((emptyErr.content[0] as { text: string }).text, /请提供 nodeUid 或 runId/);

    // 仅传 runId：整次运行产出汇总（含内部 inner_worker）
    const runOutRes = await slotTool.execute(
      "s1",
      { runId: parentRunId } as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    const runOut = JSON.parse((runOutRes.content[0] as { text: string }).text) as {
      runId: string;
      graphId: string;
      totalEntries: number;
      outputs: Array<{
        nodeUid: string;
        label: string;
        subRunId?: string;
        parentNodeUid?: string;
        contentPreview: string;
        costUsd: number;
      }>;
    };
    assert.equal(runOut.runId, parentRunId);
    assert.equal(runOut.graphId, "g_main");
    assert.equal(runOut.totalEntries, runOut.outputs.length);
    assert.ok(runOut.outputs.some((o) => o.nodeUid === "outer_worker" && o.contentPreview.includes("OUTER_PROCESSED")));
    const innerOut = runOut.outputs.find((o) => o.nodeUid === "inner_worker");
    assert.ok(innerOut, "整次运行产出必须包含内部室节点 inner_worker");
    assert.equal(innerOut.label, "室内研究员");
    assert.equal(innerOut.parentNodeUid, "chip_work");
    assert.ok(innerOut.subRunId);
    assert.match(innerOut.contentPreview, /INNER_RESULT\(OUTER_PROCESSED\(HELLO\)\)/);
    assert.equal(summarizeToolResult("inspect_slot_entries", wrapToolPayload(runOut)), `${runOut.outputs.length} 个节点产出`);

    // runId + nodeUid 过滤
    const filteredRes = await slotTool.execute(
      "s2",
      { runId: parentRunId, nodeUid: "inner_worker" } as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    const filtered = JSON.parse((filteredRes.content[0] as { text: string }).text) as typeof runOut;
    assert.equal(filtered.outputs.length, 1);
    assert.equal(filtered.outputs[0]?.nodeUid, "inner_worker");

    // 仅传 nodeUid：保持数组形态兼容
    const legacyRes = await slotTool.execute(
      "s3",
      { nodeUid: "sink" } as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    const legacyArr = JSON.parse((legacyRes.content[0] as { text: string }).text) as unknown[];
    assert.ok(Array.isArray(legacyArr) && legacyArr.length === 1);
    assert.equal(summarizeToolResult("inspect_slot_entries", wrapToolPayload(legacyArr)), "1 条槽位记录");

    // 跨图 runId 必须 404
    assert.throws(
      () => daemon.controller.listRunOutputs("g_other", parentRunId),
      /资源不存在：run/,
    );

    // Item ⑦：单节点试跑 / 助手试跑 / 室节点独立试跑 分类核验
    singleTrialRunId = (
      await daemon.controller.start({
        graphId: "g_main",
        target: { mode: "run_single_node", nodeUid: "src" },
      })
    ).runId;
    await waitForRunDone(daemon, singleTrialRunId);

    const startRunRes = (await inspectPorts.startRun!({ graphId: "g_main", budgetUsd: 0.5 })) as { runId: string };
    assistantTrialRunId = startRunRes.runId;
    await waitForRunDone(daemon, assistantTrialRunId);

    chamberTestRunId = (
      await daemon.controller.start({
        graphId: "g_main",
        chamberPath: ["chip_work"],
        chamberInputs: { in_text: "SANDBOX_IN" },
      })
    ).runId;
    await waitForRunDone(daemon, chamberTestRunId);

    const listed = daemon.controller.runList();
    const byId = new Map(listed.map((r) => [String(r.runId), r]));
    assert.equal(byId.get(parentRunId)?.runKind, "production");
    assert.equal(byId.get(parentRunId)?.targetMode, "full");

    assert.equal(byId.get(singleTrialRunId)?.runKind, "trial");
    assert.equal(byId.get(singleTrialRunId)?.targetMode, "run_single_node");

    assert.equal(byId.get(assistantTrialRunId)?.runKind, "trial");

    assert.equal(byId.get(chamberTestRunId)?.runKind, "chamber_test");
    assert.equal(byId.get(chamberTestRunId)?.chamberTest, true);
    assert.deepEqual(byId.get(chamberTestRunId)?.chamberPath, ["chip_work"]);
    assert.equal(byId.get(chamberTestRunId)?.rootGraphId, "g_main");

    // 子室运行本身也应分类为 chamber_test 且记录 parentRun / rootGraphId
    const childRun = listed.find(
      (r) => (r.parentRun as { runId?: string } | undefined)?.runId === parentRunId,
    );
    assert.ok(childRun, "run.list 应包含父运行派生的子室运行");
    assert.equal(childRun.runKind, "chamber_test");
    assert.equal(childRun.rootGraphId, "g_main");

    // run.view 透传 runKind 等元信息
    assert.equal((await daemon.controller.view(parentRunId)).runKind, "production");
    assert.equal((await daemon.controller.view(singleTrialRunId)).runKind, "trial");
    assert.equal((await daemon.controller.view(assistantTrialRunId)).runKind, "trial");
    const chView = await daemon.controller.view(chamberTestRunId);
    assert.equal(chView.runKind, "chamber_test");
    assert.equal(chView.rootGraphId, "g_main");
    assert.deepEqual(chView.chamberPath, ["chip_work"]);
    assert.equal(chView.chamberTest, true);
  } finally {
    await daemon.close("test");
  }

  // 冷启动：全新 Daemon 实例纯读盘恢复（同时验证删除父 tools.jsonl 后仍能按 parentRun 递归聚合！）
  const parentToolsFile = join(ws, ".calcite", "graphs", "g_main", "runs", parentRunId, "tools.jsonl");
  // 只保留外层 trace，移除实时转发的子 trace，验证冷启动递归遍历 parentRun 依然能完整聚合！
  const freshDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "fb-test-token-2",
    executorFactory: mockExecutors,
    modelService: null,
  });
  try {
    const coldTraces = freshDaemon.controller.tools(parentRunId);
    assert.equal(coldTraces.length, 2, "冷启动 Daemon 必须从磁盘聚合父+子工具留痕");
    assert.ok(coldTraces.some((t) => t.nodeUid === "inner_worker" && t.tool === "grep" && t.parentNodeUid === "chip_work"));

    const coldView = await freshDaemon.controller.view(parentRunId);
    assert.equal(coldView.toolTraces.length, 2, "冷启动 run.view.toolTraces 必须包含子室工具留痕");
    assert.equal(coldView.runKind, "production");

    // 验证删除父 tools.jsonl 后，仅靠子运行的 tools.jsonl + parentRun 索引仍能恢复子工具留痕
    rmSync(parentToolsFile, { force: true });
    const recoveredTraces = freshDaemon.controller.tools(parentRunId);
    assert.ok(
      recoveredTraces.some((t) => t.nodeUid === "inner_worker" && t.tool === "grep" && t.parentNodeUid === "chip_work"),
      "即使父 tools.jsonl 不含子留痕，仍必须通过 parentRun 递归从子运行目录读取",
    );
    const recoveredView = await freshDaemon.controller.view(parentRunId);
    assert.ok(
      recoveredView.toolTraces.some((t) => t.nodeUid === "inner_worker" && t.tool === "grep"),
      "即使父 tools.jsonl 缺失子留痕，run.view.toolTraces 仍须保留聚合的子留痕",
    );

    const coldListed = freshDaemon.controller.runList();
    const coldById = new Map(coldListed.map((r) => [String(r.runId), r]));
    assert.equal(coldById.get(parentRunId)?.runKind, "production");
    assert.equal(coldById.get(singleTrialRunId)?.runKind, "trial");
    assert.equal(coldById.get(assistantTrialRunId)?.runKind, "trial");
    assert.equal(coldById.get(chamberTestRunId)?.runKind, "chamber_test");
    assert.equal(coldById.get(chamberTestRunId)?.rootGraphId, "g_main");
  } finally {
    await freshDaemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Item ③ inspect_acceptance / compare_acceptance 显式 verdict: no_criteria / not_run / passed 与摘要文案", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-fb-accept-"));

  const mockExecutors: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async (req) => {
        if (node.primitive === "judge") {
          return {
            content: "通过检查",
            verdict: "PASS",
            reason: "全部达标",
            conditions: [{ criterion: "必须输出 OK", met: true }],
          };
        }
        return { content: `OK:${req.input}` };
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "fb-acc-token",
    executorFactory: mockExecutors,
    modelService: null,
  });

  try {
    // 1. 未配置 acceptance 的图：verdict === "no_criteria"
    daemon.controller.createGraph({ graphId: "g_nocrit", name: "No Criteria" });
    await daemon.controller.graphApply({
      graphId: "g_nocrit",
      baseVersion: 1,
      idempotencyKey: "init-nocrit",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "src",
          prefabId: "builtin:source-text",
          overrides: { source: { active: true, defaultContent: "hi" } },
        },
        {
          op: "instantiate_prefab",
          uid: "w1",
          prefabId: "builtin:reader",
          overrides: { outputContract: { mode: "text", acceptance: [] } },
        },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "w1", kind: "required", enabled: true } },
      ],
    });

    const mounts = new MountRegistry(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const ports = createAssistantInspectPorts({
      workspaceDir: ws,
      controller: daemon.controller,
      mounts,
      prefabs,
      modelServiceEnabled: false,
      readers: createWorkspaceFileReaders({ mounts }),
    });

    const inspectNoCrit = (await ports.inspectAcceptance!({ graphId: "g_nocrit" })) as Record<string, unknown>;
    assert.equal(inspectNoCrit.hasCriteria, false);
    assert.equal(inspectNoCrit.verdict, "no_criteria");
    assert.equal(
      summarizeToolResult("inspect_acceptance", wrapToolPayload(inspectNoCrit)),
      "无验收标准（未配置 acceptance）",
    );

    const cmpNoCrit = (await ports.compareAcceptance!({ graphId: "g_nocrit" })) as Record<string, unknown>;
    assert.equal(cmpNoCrit.ok, false);
    assert.equal(cmpNoCrit.verdict, "no_criteria");
    assert.equal(cmpNoCrit.hasCriteria, false);
    assert.equal(cmpNoCrit.passedAcceptance, false);
    assert.equal(
      summarizeToolResult("compare_acceptance", wrapToolPayload(cmpNoCrit)),
      "无验收标准（未配置 acceptance）",
    );

    // 2. 配置了 acceptance 的图：未运行时 not_run，运行并通过后 passed
    daemon.controller.createGraph({ graphId: "g_crit", name: "With Criteria" });
    await daemon.controller.graphApply({
      graphId: "g_crit",
      baseVersion: 1,
      idempotencyKey: "init-crit",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "src",
          prefabId: "builtin:source-text",
          overrides: { source: { active: true, defaultContent: "go" } },
        },
        {
          op: "instantiate_prefab",
          uid: "j1",
          prefabId: "builtin:inspector",
          overrides: {
            outputContract: { mode: "verdict", evidencePolicy: "none", acceptance: ["必须输出 OK"] },
          },
        },
        {
          op: "instantiate_prefab",
          uid: "sink",
          prefabId: "builtin:sink-preview",
          overrides: { sink: { writeFile: false, outputPath: "", format: "raw" } },
        },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "j1", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "j1", to: "sink", kind: "required", enabled: true } },
      ],
    });

    const cmpNotRun = (await ports.compareAcceptance!({ graphId: "g_crit", nodeUid: "j1" })) as Record<string, unknown>;
    assert.equal(cmpNotRun.ok, false);
    assert.equal(cmpNotRun.verdict, "not_run");
    assert.equal(cmpNotRun.hasCriteria, true);
    assert.equal(cmpNotRun.passedAcceptance, false);
    assert.equal(
      summarizeToolResult("compare_acceptance", wrapToolPayload(cmpNotRun)),
      "尚未运行（无验收记录）",
    );

    const { runId } = await daemon.controller.start({ graphId: "g_crit", goal: "验收测试" });
    await waitForRunDone(daemon, runId);

    const cmpPassed = (await ports.compareAcceptance!({ graphId: "g_crit", nodeUid: "j1", runId })) as Record<string, unknown>;
    assert.equal(cmpPassed.ok, true);
    assert.equal(cmpPassed.verdict, "passed");
    assert.equal(cmpPassed.hasCriteria, true);
    assert.equal(cmpPassed.passedAcceptance, true);
    assert.equal(
      summarizeToolResult("compare_acceptance", wrapToolPayload(cmpPassed)),
      "验收通过 · 1 通过 / 0 未通过",
    );

    // summarizeToolResult 额外覆盖 unverifiable 分支
    assert.equal(
      summarizeToolResult("compare_acceptance", wrapToolPayload({ ok: false, verdict: "unverifiable" })),
      "无法核验",
    );
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("Item ⑦ classifyRunKind 兼容无显式 runKind 的历史盘档元数据", () => {
  assert.equal(classifyRunKind({ graphId: "g1", runId: "r1", target: { mode: "full" } }), "production");
  assert.equal(classifyRunKind({ graphId: "g1", runId: "r2", target: { mode: "run_single_node" } }), "trial");
  assert.equal(classifyRunKind({ graphId: "g1", runId: "r3", runKind: "trial" }), "trial");
  assert.equal(classifyRunKind({ graphId: "g1", runId: "r4", chamberTest: true }), "chamber_test");
  assert.equal(classifyRunKind({ graphId: "g1", runId: "r5", chamberPath: ["ch1"] }), "chamber_test");
  assert.equal(
    classifyRunKind({ graphId: "g2", runId: "r6", parentRun: { runId: "r1", nodeUid: "sub1" } }),
    "chamber_test",
  );
  assert.equal(classifyRunKind({ graphId: "g1__ch_chip", runId: "r7" }), "chamber_test");
  assert.equal(classifyRunKind({ graphId: "g1", runId: "run-1__ch_chip" }), "chamber_test");
});
