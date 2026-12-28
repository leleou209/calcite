/**
 * Wave 24 UX Closure + 单室独立试运行集成回归测试。
 *
 * 覆盖：
 * 1. U0-2：节点/模型执行失败时，RunViewNode.error 与 RunView.lastError 完整透出真实报错原因；
 * 2. 单室独立试运行：run.start({ chamberPath, chamberInputs }) 支持无输出总排试跑、单跑室内单节点、
 *    自动带出外层上游最新产物、且槽位隔离落在 chamberGraphId 上（archive.get_slots_batch 不 404）；
 * 3. U1-1 & 4.3.2：workspace.create_graph / clone_graph 初始 hasDraftChanges === false，且 workspace.delete_graph 彻底删除图包；
 * 4. U1-10：非法 mcp.json 与缺失 mcpServers 返回 RpcInvalidArgumentError（HTTP 400），绝不返回 500 或误报导入 0 个。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutorFactoryV2, NodeInstanceDef, NodeRequestV2 } from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  createEmptyChamber,
  resolveChamberTestGraphId,
} from "@calcite/graph";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";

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

test("W24-1 U0-2：节点执行失败时 RunViewNode.error 与 RunView.lastError 透出真实报错", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w24-u02-"));
  const executorFactory: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:19999 (provider unreachable)");
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "w24-u02-token",
    executorFactory,
    modelService: null,
  });
  try {
    const created = (await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g_fail", name: "失败报错透出测试" },
    })) as { result: { version: number } };
    assert.equal(created.result.version, 1);

    await daemon.controller.graphApply({
      graphId: "g_fail",
      baseVersion: 1,
      idempotencyKey: "k-init-fail",
      commitMode: "draft",
      ops: [
        { op: "instantiate_prefab", prefabId: "builtin:source-text", uid: "n_src", overrides: { source: { mode: "text", defaultContent: "hi" } } },
        { op: "instantiate_prefab", prefabId: "builtin:engineer", uid: "n_w" },
        { op: "instantiate_prefab", prefabId: "builtin:sink-preview", uid: "n_sink" },
        { op: "add_edge", edge: { id: "e1", from: "n_src", to: "n_w", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "n_w", to: "n_sink", kind: "required", enabled: true } },
      ],
    });

    const started = await daemon.controller.start({ graphId: "g_fail" });
    const view = await waitForRunDone(daemon, started.runId);
    assert.equal(view.status, "failed");
    const wNode = view.nodes.find((n) => n.nodeUid === "n_w");
    assert.equal(wNode?.status, "failed");
    assert.match(String(wNode?.error ?? ""), /ECONNREFUSED/);
    assert.match(String(view.lastError ?? ""), /ECONNREFUSED/);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W24-2 单室独立试运行：无输出总排也能跑通 + chamberInputs 注入 + 室内单节点试跑 + 槽位隔离不 404", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w24-chtest-"));
  const seenPrompts: Record<string, string> = {};
  const executorFactory: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async (req: NodeRequestV2) => {
        seenPrompts[node.uid] = req.input;
        return {
          content: `[${node.uid}] processed(${req.input})`,
          cost: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, estimatedUsd: 0.0001, durationMs: 5, model: "mock" },
        };
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "w24-chtest-token",
    executorFactory,
    modelService: null,
  });
  try {
    await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g_ch", name: "单室试运行图" },
    });

    // 构造一个尚未连到 __chamber_out__ 的室节点（内部仅 __chamber_in__ -> n_a -> n_b）
    const bundle = createEmptyChamber({
      id: "c_box_inline",
      name: "测试芯片",
      inputs: [{ id: "in_prompt", label: "提示词", dataType: "text", role: "required", delivery: "bus_only", multiple: true }],
      outputs: [{ id: "out_main", label: "主输出", dataType: "text", role: "normal" }],
    });
    const innerA: NodeInstanceDef = { uid: "n_a", prefabId: "builtin:engineer", primitive: "worker", overrides: { label: "步骤 A" }, lifecycle: "active", execMode: "active" };
    const innerB: NodeInstanceDef = { uid: "n_b", prefabId: "builtin:engineer", primitive: "worker", overrides: { label: "步骤 B" }, lifecycle: "active", execMode: "active" };
    bundle.inlineGraph.nodes.n_a = innerA;
    bundle.inlineGraph.nodes.n_b = innerB;
    bundle.inlineGraph.edges.e_in_a = { id: "e_in_a", from: CHAMBER_INPUT_BUS_UID, to: "n_a", fromPort: "in_prompt", toPort: "in", kind: "required", enabled: true };
    bundle.inlineGraph.edges.e_a_b = { id: "e_a_b", from: "n_a", to: "n_b", kind: "required", enabled: true };

    await daemon.controller.graphApply({
      graphId: "g_ch",
      baseVersion: 1,
      idempotencyKey: "k-init-ch",
      commitMode: "draft",
      ops: [
        {
          op: "instantiate_prefab",
          prefabId: "builtin:chamber",
          uid: "c_box",
          overrides: {
            label: "测试芯片",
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
        },
      ],
    });

    // 1. 整个室试运行（尽管 n_b 还没连到 __chamber_out__，allowNoSink=true 应正常 completed）
    const started = (await daemon.controller.start({
      graphId: "g_ch",
      chamberPath: ["c_box"],
      chamberInputs: { in_prompt: "临时沙盒输入数据" },
    })) as { runId: string; chamberGraphId?: string };

    const expectedChamberGraphId = resolveChamberTestGraphId("g_ch", ["c_box"]);
    assert.equal(started.chamberGraphId, expectedChamberGraphId);

    const view = await waitForRunDone(daemon, started.runId);
    assert.equal(view.status, "completed");
    assert.match(seenPrompts.n_a ?? "", /临时沙盒输入数据/);
    assert.match(seenPrompts.n_b ?? "", /\[n_a\] processed/);

    // 2. 室内槽位查询（get_slots_batch & list_entries）不应 404，且携带 latestRecord 供画布/总排直显产物
    const batch = daemon.controller.getSlotsBatch(expectedChamberGraphId, "main", ["n_a", "n_b"]) as {
      slots: Record<string, { entryCount: number; latestEntry?: number; latestRecord?: { output: { content: string } } }>;
    };
    assert.equal(batch.slots.n_a?.entryCount, 1);
    assert.equal(batch.slots.n_b?.entryCount, 1);
    assert.match(batch.slots.n_b?.latestRecord?.output.content ?? "", /\[n_b\] processed/, "getSlotsBatch 必须直接返回 latestRecord 供画布卡片与总排预览显示产物");
    const listB = (await daemon.router.dispatch({
      method: "archive.list_entries",
      params: { graphId: expectedChamberGraphId, nodeUid: "n_b", branchId: "main" },
    })) as { result: Array<{ output: { content: string } }> };
    assert.match(listB.result[0]?.output.content ?? "", /\[n_b\] processed/);

    // 3. 室内单节点试跑（只跑 n_b，自动复用 n_a 的室内测试留档）
    const single = await daemon.controller.start({
      graphId: "g_ch",
      chamberPath: ["c_box"],
      chamberInputs: { in_prompt: "临时沙盒输入数据" },
      target: { mode: "run_single_node", nodeUid: "n_b" },
    });
    const singleView = await waitForRunDone(daemon, single.runId);
    assert.equal(singleView.status, "completed");
    const batchAfter = daemon.controller.getSlotsBatch(expectedChamberGraphId, "main", ["n_a", "n_b"]) as {
      slots: Record<string, { entryCount: number }>;
    };
    assert.equal(batchAfter.slots.n_a?.entryCount, 1, "单跑 n_b 不应重复执行 n_a");
    assert.equal(batchAfter.slots.n_b?.entryCount, 2, "n_b 应产出第 2 条测试留档");

    assert.equal(CHAMBER_OUTPUT_BUS_UID, "__chamber_out__");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W24-3 U1-1 / U1-10 / 4.3.2：新建与克隆无虚假草稿脏态、workspace.delete_graph 彻底删除、非法 mcp.json 报 400", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-w24-crud-"));
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "w24-crud-token",
    modelService: null,
  });
  try {
    await daemon.router.dispatch({
      method: "workspace.create_graph",
      params: { graphId: "g_a", name: "图包 A" },
    });
    const loadedA = (await daemon.router.dispatch({
      method: "graph.load",
      params: { graphId: "g_a" },
    })) as { result: { hasDraftChanges?: boolean } };
    assert.equal(loadedA.result.hasDraftChanges, false, "刚新建的图包不应误显草稿脏态");

    await daemon.router.dispatch({
      method: "workspace.clone_graph",
      params: { graphId: "g_a", toGraphId: "g_b", newName: "图包 B" },
    });
    const loadedB = (await daemon.router.dispatch({
      method: "graph.load",
      params: { graphId: "g_b" },
    })) as { result: { hasDraftChanges?: boolean } };
    assert.equal(loadedB.result.hasDraftChanges, false, "刚克隆的图包不应误显草稿脏态");

    const delRes = (await daemon.router.dispatch({
      method: "workspace.delete_graph",
      params: { graphId: "g_b" },
    })) as { result: { deleted: boolean } };
    assert.equal(delRes.result.deleted, true);

    const listRes = (await daemon.router.dispatch({
      method: "workspace.list_graphs",
      params: {},
    })) as { result: Array<{ graphId: string }> };
    assert.equal(listRes.result.some((g) => g.graphId === "g_b"), false);

    // U1-10：非法 JSON 与缺少 mcpServers 必须返回 HTTP 400，绝不返回 500
    const badJson = (await daemon.router.dispatch({
      method: "tools.import_mcp_json",
      params: { raw: "{not-json" },
    })) as { error?: { httpStatus?: number; code?: number } };
    assert.equal(badJson.error?.httpStatus, 400);

    const missingKey = (await daemon.router.dispatch({
      method: "tools.import_mcp_json",
      params: { raw: JSON.stringify({ hello: "world" }) },
    })) as { error?: { httpStatus?: number; code?: number } };
    assert.equal(missingKey.error?.httpStatus, 400);
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});
