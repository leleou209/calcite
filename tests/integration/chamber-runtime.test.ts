/**
 * Stage 3 集成测试：室节点（Chamber / 芯片内联子图）端到端运行期执行。
 *
 * 覆盖：
 * 1. 多输入室节点：3 路外部输入（img / doc / unused_extra），内部仅引线 img→node_a、doc→node_b，
 *    unused_extra 未引线 → 验证精准隔离投递、未引线不阻塞、附件透传、portOutputs 分路交付与成本聚合；
 * 2. 室中室多层嵌套（3 层与 7 层深度嵌套）：验证输入沿各层输入总排逐级下钻，内层结果沿各层输出总排
 *    逐级回传至外层 sink，且内联室节点零机械深度上限（不受外部子图 5 层熔断限制）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutorFactoryV2,
  GraphOp,
  MediaAttachment,
  NodeInstanceDef,
  NodeRequestV2,
  PortDef,
} from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  createEmptyChamber,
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

test("室节点多输入剪枝与多输出 portOutputs 分路交付（含附件透传与成本聚合）", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-chamber-multi-"));
  const seenRequests = new Map<string, NodeRequestV2>();

  const mockExecutors: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async (req) => {
        seenRequests.set(node.uid, req);
        if (node.uid === "node_a") {
          const attNames = (req.attachments ?? []).map((a) => a.uri).join(",");
          return {
            content: `A_OUT(${req.input})[att:${attNames}]`,
            ...(req.attachments && req.attachments.length > 0
              ? { attachments: req.attachments }
              : {}),
            cost: {
              inputTokens: 100,
              outputTokens: 40,
              cacheReadTokens: 0,
              estimatedUsd: 0.02,
              durationMs: 12,
              model: "mock-model",
            },
          };
        }
        if (node.uid === "node_b") {
          return {
            content: `B_OUT(${req.input})`,
            cost: {
              inputTokens: 80,
              outputTokens: 30,
              cacheReadTokens: 0,
              estimatedUsd: 0.015,
              durationMs: 10,
              model: "mock-model",
            },
          };
        }
        return { content: `DEFAULT(${req.input})` };
      },
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "chamber-test-token",
    executorFactory: mockExecutors,
    modelService: null,
  });

  try {
    daemon.controller.createGraph({ graphId: "g_multi", name: "Multi-Input Chamber Test" });

    const refAttachment: MediaAttachment = {
      id: "att_img_1",
      kind: "image",
      uri: "assets/ref.png",
      mimeType: "image/png",
      name: "ref.png",
    };

    const chipNode = makeChamberInstance("chip_multi", {
      label: "多路芯片",
      inputs: [
        { id: "img", label: "参考图", dataType: "image" },
        { id: "doc", label: "需求文档", dataType: "text" },
        { id: "unused_extra", label: "未引线多余输入", dataType: "text" },
      ],
      outputs: [
        { id: "out_a", label: "视觉输出", dataType: "text" },
        { id: "out_b", label: "文档输出", dataType: "text" },
      ],
      buildInline: (inline) => {
        inline.nodes.node_a = {
          uid: "node_a",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "图像分析" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.nodes.node_b = {
          uid: "node_b",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "文档分析" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e_in_img: {
            id: "e_in_img",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "img",
            to: "node_a",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e_in_doc: {
            id: "e_in_doc",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "doc",
            to: "node_b",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e_out_a: {
            id: "e_out_a",
            from: "node_a",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out_a",
            kind: "required",
            enabled: true,
          },
          e_out_b: {
            id: "e_out_b",
            from: "node_b",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out_b",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    const ops: GraphOp[] = [
      {
        op: "instantiate_prefab",
        uid: "src_img",
        prefabId: "builtin:source-media",
        overrides: {
          label: "图片源",
          source: {
            active: true,
            mode: "media",
            defaultContent: "IMG_PAYLOAD",
            attachments: [refAttachment],
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "src_doc",
        prefabId: "builtin:source-text",
        overrides: {
          label: "文档源",
          source: { active: true, mode: "text", defaultContent: "DOC_PAYLOAD" },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "src_unused",
        prefabId: "builtin:source-text",
        overrides: {
          label: "未引线源",
          source: { active: true, mode: "text", defaultContent: "UNUSED_SECRET_DO_NOT_LEAK" },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "chip_multi",
        prefabId: "builtin:chamber",
        overrides: chipNode.overrides,
      },
      {
        op: "instantiate_prefab",
        uid: "sink_a",
        prefabId: "builtin:sink-preview",
        overrides: { label: "交付 A", sink: { writeFile: false, outputPath: "", format: "raw" } },
      },
      {
        op: "instantiate_prefab",
        uid: "sink_b",
        prefabId: "builtin:sink-preview",
        overrides: { label: "交付 B", sink: { writeFile: false, outputPath: "", format: "raw" } },
      },
      {
        op: "add_edge",
        edge: { id: "e1", from: "src_img", to: "chip_multi", toPort: "img", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e2", from: "src_doc", to: "chip_multi", toPort: "doc", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e3", from: "src_unused", to: "chip_multi", toPort: "unused_extra", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e4", from: "chip_multi", fromPort: "out_a", to: "sink_a", toPort: "in", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e5", from: "chip_multi", fromPort: "out_b", to: "sink_b", toPort: "in", kind: "required", enabled: true },
      },
    ];

    await daemon.controller.graphApply({
      graphId: "g_multi",
      baseVersion: 1,
      idempotencyKey: "init-g-multi",
      ops,
    });

    const { runId } = await daemon.controller.start({ graphId: "g_multi", goal: "测试多输入室节点" });
    const view = await waitForRunDone(daemon, runId);

    assert.equal(view.status, "completed", `运行应成功完成，实际为 ${view.status} (${view.finalReason})`);

    // 验证内部节点精准隔离：node_a 仅收到 img，node_b 仅收到 doc，unused_extra 绝不泄漏且不阻塞
    const reqA = seenRequests.get("node_a");
    const reqB = seenRequests.get("node_b");
    assert.ok(reqA, "node_a 必须已执行");
    assert.ok(reqB, "node_b 必须已执行");
    assert.equal(reqA.input, "IMG_PAYLOAD");
    assert.deepEqual(
      (reqA.attachments ?? []).map((a) => a.uri),
      ["assets/ref.png"],
    );
    assert.ok(!reqA.input.includes("DOC_PAYLOAD"), "node_a 不得收到 doc 负载");
    assert.ok(!reqA.input.includes("UNUSED_SECRET_DO_NOT_LEAK"), "node_a 不得收到未引线负载");

    assert.equal(reqB.input, "DOC_PAYLOAD");
    assert.equal((reqB.attachments ?? []).length, 0, "node_b 不得收到 img 附件");
    assert.ok(!reqB.input.includes("IMG_PAYLOAD"), "node_b 不得收到 img 负载");
    assert.ok(!reqB.input.includes("UNUSED_SECRET_DO_NOT_LEAK"), "node_b 不得收到未引线负载");

    // 验证外层两个 sink 分别收到各自端口的 portOutputs 产出
    const sinkAEntry = daemon.controller.archiveGetEntry("g_multi", "sink_a") as {
      output?: { content?: string; attachments?: MediaAttachment[] };
    } | null;
    const sinkBEntry = daemon.controller.archiveGetEntry("g_multi", "sink_b") as {
      output?: { content?: string; attachments?: MediaAttachment[] };
    } | null;

    assert.equal(sinkAEntry?.output?.content, "A_OUT(IMG_PAYLOAD)[att:assets/ref.png]");
    assert.deepEqual(
      (sinkAEntry?.output?.attachments ?? []).map((a) => a.uri),
      ["assets/ref.png"],
    );
    assert.equal(sinkBEntry?.output?.content, "B_OUT(DOC_PAYLOAD)");
    assert.equal((sinkBEntry?.output?.attachments ?? []).length, 0);

    // 验证内部成本已准确聚合到外层室节点与总账单
    assert.ok(Math.abs(view.costSummary.totalUsd - 0.035) < 1e-6, `期望聚合费用 0.035，实际 ${view.costSummary.totalUsd}`);
    assert.equal(view.costSummary.totalTokens, 250);
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});

test("室中室多层嵌套（3 层加工链路 + 7 层深嵌套零深度上限）端到端贯通", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-chamber-nested-"));

  const mockExecutors: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async (req) => ({
        content: `[${node.uid}:${req.input}]`,
        cost: {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 0,
          estimatedUsd: 0.001,
          durationMs: 2,
          model: "mock-nested",
        },
      }),
      reset: async () => undefined,
      refresh: () => undefined,
      dispose: () => undefined,
    }),
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: "chamber-nested-token",
    executorFactory: mockExecutors,
    modelService: null,
  });

  try {
    // ── 子用例 A：3 层室中室（外层 chip_l1 -> 中层 chip_l2 -> 内层 chip_l3 -> w_leaf）──
    const chipL3 = makeChamberInstance("chip_l3", {
      label: "L3 内核芯片",
      inputs: [{ id: "in3", label: "L3 输入", dataType: "text" }],
      outputs: [{ id: "out3", label: "L3 输出", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.w_leaf = {
          uid: "w_leaf",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "叶工位" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e3_in: {
            id: "e3_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in3",
            to: "w_leaf",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e3_out: {
            id: "e3_out",
            from: "w_leaf",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out3",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    const chipL2 = makeChamberInstance("chip_l2", {
      label: "L2 中层芯片",
      inputs: [{ id: "in2", label: "L2 输入", dataType: "text" }],
      outputs: [{ id: "out2", label: "L2 输出", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.chip_l3 = chipL3;
        inline.nodes.w_mid_post = {
          uid: "w_mid_post",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "中层后处理" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e2_in: {
            id: "e2_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in2",
            to: "chip_l3",
            toPort: "in3",
            kind: "required",
            enabled: true,
          },
          e2_mid: {
            id: "e2_mid",
            from: "chip_l3",
            fromPort: "out3",
            to: "w_mid_post",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e2_out: {
            id: "e2_out",
            from: "w_mid_post",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out2",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    const chipL1 = makeChamberInstance("chip_l1", {
      label: "L1 外层芯片",
      inputs: [{ id: "in1", label: "L1 输入", dataType: "text" }],
      outputs: [{ id: "out1", label: "L1 输出", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.w_outer_pre = {
          uid: "w_outer_pre",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "外层预处理" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.nodes.chip_l2 = chipL2;
        inline.edges = {
          e1_in: {
            id: "e1_in",
            from: CHAMBER_INPUT_BUS_UID,
            fromPort: "in1",
            to: "w_outer_pre",
            toPort: "in",
            kind: "required",
            enabled: true,
          },
          e1_mid: {
            id: "e1_mid",
            from: "w_outer_pre",
            to: "chip_l2",
            toPort: "in2",
            kind: "required",
            enabled: true,
          },
          e1_out: {
            id: "e1_out",
            from: "chip_l2",
            fromPort: "out2",
            to: CHAMBER_OUTPUT_BUS_UID,
            toPort: "out1",
            kind: "required",
            enabled: true,
          },
        };
      },
    });

    daemon.controller.createGraph({ graphId: "g_nested_3", name: "3-Level Nested Chamber" });
    await daemon.controller.graphApply({
      graphId: "g_nested_3",
      baseVersion: 1,
      idempotencyKey: "init-nested-3",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "src",
          prefabId: "builtin:source-text",
          overrides: { source: { active: true, mode: "text", defaultContent: "SEED" } },
        },
        {
          op: "instantiate_prefab",
          uid: "chip_l1",
          prefabId: "builtin:chamber",
          overrides: chipL1.overrides,
        },
        {
          op: "instantiate_prefab",
          uid: "snk",
          prefabId: "builtin:sink-preview",
          overrides: { sink: { writeFile: false, outputPath: "", format: "raw" } },
        },
        {
          op: "add_edge",
          edge: { id: "e_top_in", from: "src", to: "chip_l1", toPort: "in1", kind: "required", enabled: true },
        },
        {
          op: "add_edge",
          edge: { id: "e_top_out", from: "chip_l1", fromPort: "out1", to: "snk", toPort: "in", kind: "required", enabled: true },
        },
      ],
    });

    const { runId: run3 } = await daemon.controller.start({ graphId: "g_nested_3", goal: "3 层嵌套验证" });
    const view3 = await waitForRunDone(daemon, run3);
    assert.equal(view3.status, "completed", `3 层嵌套应成功，实际 ${view3.status} (${view3.finalReason})`);

    const snk3 = daemon.controller.archiveGetEntry("g_nested_3", "snk") as {
      output?: { content?: string };
    } | null;
    assert.equal(snk3?.output?.content, "[w_mid_post:[w_leaf:[w_outer_pre:SEED]]]");
    assert.ok(Math.abs(view3.costSummary.totalUsd - 0.003) < 1e-6);

    // ── 子用例 B：7 层深嵌套（超过外部子图 5 层熔断上限，证明室节点零机械深度上限）──
    let currentChip = makeChamberInstance("deep_c7", {
      inputs: [{ id: "in", label: "输入", dataType: "text" }],
      outputs: [{ id: "out", label: "输出", dataType: "text" }],
      buildInline: (inline) => {
        inline.nodes.w_deep7 = {
          uid: "w_deep7",
          prefabId: "builtin:reader",
          primitive: "worker",
          overrides: { label: "第 7 层内核" },
          lifecycle: "active",
          execMode: "active",
        };
        inline.edges = {
          e_in: { id: "e_in", from: CHAMBER_INPUT_BUS_UID, fromPort: "in", to: "w_deep7", toPort: "in", kind: "required", enabled: true },
          e_out: { id: "e_out", from: "w_deep7", to: CHAMBER_OUTPUT_BUS_UID, toPort: "out", kind: "required", enabled: true },
        };
      },
    });
    for (let level = 6; level >= 1; level -= 1) {
      const child = currentChip;
      const uid = `deep_c${level}`;
      currentChip = makeChamberInstance(uid, {
        inputs: [{ id: "in", label: "输入", dataType: "text" }],
        outputs: [{ id: "out", label: "输出", dataType: "text" }],
        buildInline: (inline) => {
          inline.nodes[child.uid] = child;
          inline.edges = {
            e_in: { id: "e_in", from: CHAMBER_INPUT_BUS_UID, fromPort: "in", to: child.uid, toPort: "in", kind: "required", enabled: true },
            e_out: { id: "e_out", from: child.uid, fromPort: "out", to: CHAMBER_OUTPUT_BUS_UID, toPort: "out", kind: "required", enabled: true },
          };
        },
      });
    }

    daemon.controller.createGraph({ graphId: "g_nested_7", name: "7-Level Deep Chamber" });
    await daemon.controller.graphApply({
      graphId: "g_nested_7",
      baseVersion: 1,
      idempotencyKey: "init-nested-7",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "src7",
          prefabId: "builtin:source-text",
          overrides: { source: { active: true, mode: "text", defaultContent: "DEEP_OK" } },
        },
        {
          op: "instantiate_prefab",
          uid: "deep_c1",
          prefabId: "builtin:chamber",
          overrides: currentChip.overrides,
        },
        {
          op: "instantiate_prefab",
          uid: "snk7",
          prefabId: "builtin:sink-preview",
          overrides: { sink: { writeFile: false, outputPath: "", format: "raw" } },
        },
        {
          op: "add_edge",
          edge: { id: "e7_in", from: "src7", to: "deep_c1", toPort: "in", kind: "required", enabled: true },
        },
        {
          op: "add_edge",
          edge: { id: "e7_out", from: "deep_c1", fromPort: "out", to: "snk7", toPort: "in", kind: "required", enabled: true },
        },
      ],
    });

    const { runId: run7 } = await daemon.controller.start({ graphId: "g_nested_7", goal: "7 层深嵌套验证" });
    const view7 = await waitForRunDone(daemon, run7);
    assert.equal(view7.status, "completed", `7 层深嵌套不得触发深度熔断，实际 ${view7.status} (${view7.finalReason})`);

    const snk7 = daemon.controller.archiveGetEntry("g_nested_7", "snk7") as {
      output?: { content?: string };
    } | null;
    assert.equal(snk7?.output?.content, "[w_deep7:DEEP_OK]");
  } finally {
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});
