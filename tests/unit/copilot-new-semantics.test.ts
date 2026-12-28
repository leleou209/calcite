/**
 * Phase 1：AI 助手与新图语义全面兼容回归测试。
 *
 * 覆盖：
 * 1. GraphOp Schema 支持 add_edge.fromPort / toPort 与 rebind_node_prefab；
 * 2. compactPrefab / buildCopilotContext 携带 nodeClass、chamber 摘要与端口信息且严守 240B 预算；
 * 3. list_prefabs 支持按 12 类 nodeClass 精确检索；
 * 4. PrefabRegistry / GraphEditor 对 mediaGen / bundleOps / knowledge / verifier 做受控浅合并；
 * 5. validate_ops / submit_proposal 完整通过 12 类新节点 + 强类型端口 + 室节点；
 * 6. inspect_node 透视室节点总排与任意层级嵌套 chamberPath；
 * 7. 工具白名单红线（严禁 bash / write / 任意 MCP 工具渗入助手）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSISTANT_TOOL_NAMES,
  assertAssistantToolAllowlist,
  buildAssistantTools,
  buildCopilotContext,
  compactPrefab,
  GRAPH_OP_SPEC,
  InMemoryProposalSink,
  isValidGraphOps,
  PREFAB_ENTRY_BUDGET_BYTES,
  summarizeToolResult,
} from "@calcite/copilot";
import {
  createEmptyChamber,
  GraphEditor,
  GraphPackageStore,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

function makeWorkspace(): { dir: string; store: GraphPackageStore; prefabs: PrefabRegistry; editor: GraphEditor } {
  const dir = mkdtempSync(join(tmpdir(), "calcite-copilot-sem-"));
  const store = new GraphPackageStore(dir);
  const prefabs = new PrefabRegistry({ workspaceDir: dir });
  const editor = new GraphEditor({ store, prefabs });
  store.commitVersion({
    schemaVersion: 2,
    id: "g_sem",
    name: "语义测试图",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
  });
  return { dir, store, prefabs, editor };
}

function parseToolText(result: unknown): unknown {
  const rec = result as { content: Array<{ type: string; text: string }> };
  return JSON.parse(rec.content[0]!.text);
}

test("isValidGraphOps：支持 add_edge.fromPort/toPort 与 rebind_node_prefab", () => {
  assert.equal(
    isValidGraphOps([
      {
        op: "add_edge",
        edge: {
          id: "e_typed",
          from: "img_src",
          to: "draw_1",
          fromPort: "required",
          toPort: "ref_image",
          kind: "required",
          enabled: true,
        },
      },
      {
        op: "rebind_node_prefab",
        uid: "draw_1",
        prefabId: "builtin:media-image",
        clearMatchingOverrides: true,
      },
    ]),
    true,
  );
  assert.equal(isValidGraphOps([{ type: "add_edge" }]), false);
  assert.ok(GRAPH_OP_SPEC.includes("fromPort"), "GRAPH_OP_SPEC 必须文档化 fromPort");
  assert.ok(GRAPH_OP_SPEC.includes("toPort"), "GRAPH_OP_SPEC 必须文档化 toPort");
  assert.ok(GRAPH_OP_SPEC.includes("builtin:chamber"), "GRAPH_OP_SPEC 必须文档化室节点");
  assert.ok(GRAPH_OP_SPEC.includes("rebind_node_prefab"), "GRAPH_OP_SPEC 必须文档化 rebind_node_prefab");
});

test("compactPrefab：全部内置预制件携带 nodeClass、描述非空且 ≤240 字节", () => {
  const { dir, prefabs } = makeWorkspace();
  try {
    const entries = prefabs.list().map(compactPrefab);
    assert.ok(entries.length >= 38, `内置预制件应 ≥38 个，实际 ${entries.length}`);
    for (const entry of entries) {
      assert.ok(entry.nodeClass, `预制件缺少 nodeClass：${entry.id}`);
      const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
      assert.ok(
        bytes <= PREFAB_ENTRY_BUDGET_BYTES,
        `预制件 ${entry.id} 超预算：${bytes} > ${PREFAB_ENTRY_BUDGET_BYTES}`,
      );
      assert.ok(entry.oneLineDesc.length > 0, `预制件 ${entry.id} 一句话描述为空`);
    }
    assert.equal(entries.find((e) => e.id === "builtin:media-image")?.nodeClass, "media_image");
    assert.equal(entries.find((e) => e.id === "builtin:media-video")?.nodeClass, "media_video");
    assert.equal(entries.find((e) => e.id === "builtin:bundle-pack")?.nodeClass, "bundle_ops");
    assert.equal(entries.find((e) => e.id === "builtin:knowledge-rag")?.nodeClass, "knowledge");
    assert.equal(entries.find((e) => e.id === "builtin:chamber")?.nodeClass, "chamber");
    assert.equal(entries.find((e) => e.id === "builtin:judge-compare")?.nodeClass, "verifier");
    assert.equal(entries.find((e) => e.id === "builtin:sink-artifact")?.nodeClass, "delivery");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("list_prefabs 工具：支持按 nodeClass 精准过滤 12 类一等节点", async () => {
  const { dir, store, prefabs } = makeWorkspace();
  try {
    const sink = new InMemoryProposalSink();
    const tools = buildAssistantTools({ graphId: "g_sem", store, prefabs, sink });
    const listPrefabs = tools.find((t) => t.name === "list_prefabs")!;

    const mediaImages = parseToolText(
      await listPrefabs.execute("c1", { nodeClass: "media_image" }, undefined, undefined, {} as never),
    ) as Array<{ id: string; nodeClass: string }>;
    assert.ok(mediaImages.some((p) => p.id === "builtin:media-image"));
    assert.ok(mediaImages.every((p) => p.nodeClass === "media_image"));

    const chambers = parseToolText(
      await listPrefabs.execute("c2", { nodeClass: "chamber" }, undefined, undefined, {} as never),
    ) as Array<{ id: string; nodeClass: string }>;
    assert.ok(chambers.some((p) => p.id === "builtin:chamber"));

    const knowledge = parseToolText(
      await listPrefabs.execute("c3", { nodeClass: "knowledge" }, undefined, undefined, {} as never),
    ) as Array<{ id: string; nodeClass: string }>;
    assert.ok(knowledge.length >= 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PrefabRegistry & GraphEditor：新节点配置块（mediaGen/bundleOps/knowledge/verifier）浅合并保留默认键", async () => {
  const { dir, store, prefabs, editor } = makeWorkspace();
  try {
    const res = await editor.apply("g_sem", {
      baseVersion: 1,
      idempotencyKey: "k-merge-1",
      commitMode: "draft",
      ops: [
        {
          op: "instantiate_prefab",
          uid: "draw_1",
          prefabId: "builtin:media-image",
          overrides: {
            mediaGen: { prompt: "水墨雪山" } as never,
          },
        },
        {
          op: "patch_node_overrides",
          uid: "draw_1",
          patch: {
            mediaGen: { aspectRatio: "9:16" } as never,
          },
        },
      ],
    });
    assert.equal(res.ok, true);
    const topology = store.loadTopology("g_sem")!;
    const resolved = prefabs.resolveInstance(topology.nodes["draw_1"]!);
    assert.equal(resolved.mediaGen?.kind, "image", "浅合并后 kind 不应被擦除");
    assert.equal(resolved.mediaGen?.prompt, "水墨雪山", "先写入的 prompt 不应被二次 patch 擦除");
    assert.equal(resolved.mediaGen?.aspectRatio, "9:16", "二次 patch 的 aspectRatio 应生效");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate_ops + buildCopilotContext + inspect_node：全量兼容强类型端口、12 类节点与多层嵌套室节点", async () => {
  const { dir, store, prefabs, editor } = makeWorkspace();
  try {
    // 构造两层嵌套室节点（外室 → 内室 → 内部绘图节点）
    const innerChamber = createEmptyChamber({
      id: "ch_inner_inline",
      name: "内室",
      inputs: [{ id: "in_prompt", label: "提示词", dataType: "text", role: "required" }],
      outputs: [{ id: "out_img", label: "成图", dataType: "image", role: "normal" }],
    });
    innerChamber.inlineGraph.nodes["inner_draw"] = {
      uid: "inner_draw",
      prefabId: "builtin:media-image",
      primitive: "worker",
      overrides: { label: "内室绘图", mediaGen: { kind: "image", prompt: "测试" } },
      lifecycle: "active",
      execMode: "active",
    };

    const outerChamber = createEmptyChamber({
      id: "ch_outer_inline",
      name: "外室",
      inputs: [{ id: "in_main", label: "总输入", dataType: "any", role: "required" }],
      outputs: [{ id: "out_main", label: "总输出", dataType: "any", role: "normal" }],
    });
    outerChamber.inlineGraph.nodes["ch_inner"] = {
      uid: "ch_inner",
      prefabId: "builtin:chamber",
      primitive: "subgraph",
      overrides: {
        label: "嵌套内室",
        ports: innerChamber.ports,
        subgraph: {
          mode: "chamber",
          targetGraphId: "",
          inputMap: {},
          outputMap: {},
          inlineGraph: innerChamber.inlineGraph,
          inlineLayout: innerChamber.inlineLayout,
        },
      },
      lifecycle: "active",
      execMode: "active",
    };
    outerChamber.inlineGraph.edges["e_in_inner"] = {
      id: "e_in_inner",
      from: "__chamber_in__",
      fromPort: "in_main",
      to: "ch_inner",
      toPort: "in_prompt",
      kind: "required",
      enabled: true,
    };

    const ops = [
      { op: "instantiate_prefab", uid: "src_img", prefabId: "builtin:source-media" },
      {
        op: "instantiate_prefab",
        uid: "draw_main",
        prefabId: "builtin:media-image",
        overrides: { label: "主海报绘图", mediaGen: { prompt: "方解石晶体" } },
      },
      { op: "instantiate_prefab", uid: "pack_1", prefabId: "builtin:bundle-pack" },
      { op: "instantiate_prefab", uid: "kb_1", prefabId: "builtin:knowledge-rag" },
      {
        op: "instantiate_prefab",
        uid: "cmp_1",
        prefabId: "builtin:judge-compare",
        overrides: {
          verifier: {
            mode: "compare_picker",
            quotaLoop: { enabled: true, targetCount: 2, maxRounds: 3 },
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "ch_outer",
        prefabId: "builtin:chamber",
        overrides: {
          label: "外层芯片室",
          ports: outerChamber.ports,
          subgraph: {
            mode: "chamber",
            targetGraphId: "",
            inputMap: {},
            outputMap: {},
            inlineGraph: outerChamber.inlineGraph,
            inlineLayout: outerChamber.inlineLayout,
          },
        },
      },
      {
        op: "instantiate_prefab",
        uid: "snk_1",
        prefabId: "builtin:sink-artifact",
        overrides: {
          sink: { writeFile: true, outputPath: "out/report.md", format: "markdown", writeMode: "timestamped", exportAttachments: true },
        },
      },
      {
        op: "add_edge",
        edge: { id: "e1", from: "src_img", fromPort: "required", to: "draw_main", toPort: "ref_image", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e2", from: "draw_main", fromPort: "image", to: "pack_1", toPort: "in", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e3", from: "kb_1", to: "cmp_1", toPort: "cand_a", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e4", from: "pack_1", to: "ch_outer", toPort: "in_main", kind: "required", enabled: true },
      },
      {
        op: "add_edge",
        edge: { id: "e5", from: "ch_outer", fromPort: "out_main", to: "snk_1", toPort: "in", kind: "required", enabled: true },
      },
    ];

    assert.equal(isValidGraphOps(ops), true, "含 12 类新节点与强类型端口的 ops 必须通过 Schema 校验");

    const sink = new InMemoryProposalSink();
    const tools = buildAssistantTools({ graphId: "g_sem", store, prefabs, sink });
    const validateOps = tools.find((t) => t.name === "validate_ops")!;
    const inspectNode = tools.find((t) => t.name === "inspect_node")!;

    const val = parseToolText(
      await validateOps.execute("v1", { ops }, undefined, undefined, {} as never),
    ) as { ok: boolean; errors: unknown[] };
    assert.equal(val.ok, true, `validate_ops 应通过，实际 errors=${JSON.stringify(val.errors)}`);

    const applied = await editor.apply("g_sem", {
      baseVersion: 1,
      idempotencyKey: "k-apply-sem",
      commitMode: "draft",
      ops: ops as never,
    });
    assert.equal(applied.ok, true);

    // buildCopilotContext 正确携带 nodeClass / chamber / fromPort / toPort
    const ctx = buildCopilotContext("g_sem", store, prefabs);
    const chEntry = ctx.graph!.nodes.find((n) => n.uid === "ch_outer")!;
    assert.equal(chEntry.nodeClass, "chamber");
    assert.equal(chEntry.isChamber, true);
    assert.equal(chEntry.chamberInnerCount, 1);
    const edge1 = ctx.graph!.edges.find((e) => e.id === "e1")!;
    assert.equal(edge1.fromPort, "required");
    assert.equal(edge1.toPort, "ref_image");

    // inspect_node 顶层看室节点：含内部节点摘要与总排引脚计数
    const outerInfo = parseToolText(
      await inspectNode.execute("i1", { uid: "ch_outer" }, undefined, undefined, {} as never),
    ) as {
      nodeClass: string;
      chamber?: { innerNodeCount: number; pinUsage?: { inputPinUsage: Record<string, number> } };
    };
    assert.equal(outerInfo.nodeClass, "chamber");
    assert.equal(outerInfo.chamber?.innerNodeCount, 1);
    assert.equal(outerInfo.chamber?.pinUsage?.inputPinUsage["in_main"], 1);

    // inspect_node 穿透两层嵌套室节点
    const deepDrawRaw = await inspectNode.execute(
      "i2",
      { uid: "inner_draw", chamberPath: ["ch_outer", "ch_inner"] },
      undefined,
      undefined,
      {} as never,
    );
    const deepDraw = parseToolText(deepDrawRaw) as { uid: string; nodeClass: string; chamberPath: string[] };
    assert.equal(deepDraw.uid, "inner_draw");
    assert.equal(deepDraw.nodeClass, "media_image");
    assert.deepEqual(deepDraw.chamberPath, ["ch_outer", "ch_inner"]);
    assert.equal(
      summarizeToolResult("inspect_node", deepDrawRaw),
      "ch_outer/ch_inner/inner_draw · builtin:media-image",
    );

    // 工具白名单红线不变
    assert.equal(ASSISTANT_TOOL_NAMES.length, 34);
    assert.throws(() => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "mcp_arbitrary_write"]), /越权工具/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
