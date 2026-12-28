/**
 * B4 内核护栏 + 助手手册回归：
 * 1. diagnoseGraphV2 对 boundary 默认端口（source→required / sink→in）之外的
 *    显式 fromPort / toPort 发非阻断 W_port_unresolved，不再 0/0 静默通过；
 * 2. 有效默认端口 / 自定义有效端口不误报；
 * 3. list_prefabs({ prefabId }) 对无显式 ports 的 boundary prefab 返回真实默认端口，
 *    避免模型猜 text / artifact。
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EdgeDefV2, GraphTopologyDef, NodeInstanceDef } from "@calcite/contract";
import { GraphPackageStore, diagnoseGraphV2 } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { buildCopilotTools, InMemoryProposalSink } from "@calcite/copilot";

const sharedWorkspace = mkdtempSync(join(tmpdir(), "calcite-b4-port-"));
const prefabs = new PrefabRegistry({ workspaceDir: sharedWorkspace });
prefabs.loadAll();
after(() => rmSync(sharedWorkspace, { recursive: true, force: true }));

function prefabNode(uid: string, prefabId: string, extra: Partial<NodeInstanceDef> = {}): NodeInstanceDef {
  const def = prefabs.get(prefabId);
  assert.ok(def, `预制件 ${prefabId} 必须存在`);
  return {
    uid,
    primitive: def.primitive,
    prefabId,
    syncedPrefabVersion: def.version,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

function edge(id: string, from: string, to: string, extra: Partial<EdgeDefV2> = {}): EdgeDefV2 {
  return { id, from, to, kind: "required", enabled: true, ...extra };
}

function topology(id: string, nodes: NodeInstanceDef[], edges: EdgeDefV2[]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: Object.fromEntries(edges.map((item) => [item.id, item])),
  };
}

function portWarnings(graph: GraphTopologyDef): ReturnType<typeof diagnoseGraphV2> {
  return diagnoseGraphV2(graph, prefabs).filter((diag) => diag.code === "W_port_unresolved");
}

function parseToolText(result: unknown): unknown {
  const rec = result as { content: Array<{ type: string; text: string }> };
  return JSON.parse(rec.content[0]!.text);
}

test("B4 diagnose：source-text 的 fromPort=text / sink-artifact 的 toPort=artifact 各报非阻断 W_port_unresolved", () => {
  const graph = topology(
    "g_b4_bad_ports",
    [
      prefabNode("src", "builtin:source-text"),
      prefabNode("eng", "builtin:engineer"),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e_src", "src", "eng", { fromPort: "text" }),
      edge("e_sink", "eng", "snk", { toPort: "artifact" }),
    ],
  );
  const warnings = portWarnings(graph);
  assert.equal(warnings.length, 2, "每条引用未解析端口的边都应产生一条警告");
  assert.ok(warnings.every((diag) => diag.severity === "warning"), "W_port_unresolved 必须是非阻断 warning");
  const sourceWarning = warnings.find((diag) => diag.edgeId === "e_src");
  const sinkWarning = warnings.find((diag) => diag.edgeId === "e_sink");
  assert.ok(sourceWarning?.message.includes("text"));
  assert.ok(sourceWarning?.message.includes("required"), "警告应列出真实有效输出口 required");
  assert.ok(sinkWarning?.message.includes("artifact"));
  assert.ok(sinkWarning?.message.includes("in"), "警告应列出真实有效输入口 in");
  // 仅端口警告，不得因端口未解析新增阻断 error。
  const errors = diagnoseGraphV2(graph, prefabs).filter((diag) => diag.severity === "error");
  assert.equal(errors.length, 0, "合法图 + 非法端口只能给 warning，不能阻断");
});

test("B4 diagnose：boundary 默认 required / in 与自定义有效 json_out / json_in 不误报", () => {
  const boundaryGraph = topology(
    "g_b4_valid_boundary_ports",
    [
      prefabNode("src", "builtin:source-text"),
      prefabNode("eng", "builtin:engineer"),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e_src", "src", "eng", { fromPort: "required" }),
      edge("e_sink", "eng", "snk", { toPort: "in" }),
    ],
  );
  assert.equal(portWarnings(boundaryGraph).length, 0, "boundary 默认端口 required / in 必须被接受");

  const customGraph = topology(
    "g_b4_valid_custom_ports",
    [
      prefabNode("src", "builtin:source-text"),
      {
        uid: "custom_out",
        primitive: "worker",
        overrides: {
          ports: { outputs: [{ id: "json_out", label: "JSON 产物", dataType: "json", role: "normal" }] },
        },
        lifecycle: "active",
        execMode: "active",
      },
      {
        uid: "custom_in",
        primitive: "sink",
        overrides: {
          ports: { inputs: [{ id: "json_in", label: "JSON 输入", dataType: "json", role: "required" }] },
        },
        lifecycle: "active",
        execMode: "active",
      },
    ],
    [
      edge("e_custom", "custom_out", "custom_in", { fromPort: "json_out", toPort: "json_in" }),
    ],
  );
  assert.equal(portWarnings(customGraph).length, 0, "自定义有效端口不得被误判");
});

test("B4 diagnose：显式端口非法时即使 config.ports 为空也必须有诊断（不再 0/0 静默通过）", () => {
  const graph = topology(
    "g_b4_empty_ports",
    [
      prefabNode("src", "builtin:source-text"),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [edge("e_direct", "src", "snk", { fromPort: "text", toPort: "artifact" })],
  );
  const warnings = portWarnings(graph);
  assert.equal(warnings.length, 1, "同一条边的两端端口都非法时合并为一条警告，但绝不静默");
  assert.ok(warnings[0]!.message.includes("src.text"));
  assert.ok(warnings[0]!.message.includes("snk.artifact"));
});

test("B4 assistant handbook：boundary prefab 无显式 ports 时返回默认 required / in，不再出现空端口手册", async () => {
  const dir = mkdtempSync(join(tmpdir(), "calcite-b4-manual-"));
  try {
    mkdirSync(dir, { recursive: true });
    const store = new GraphPackageStore(dir);
    store.commitVersion({
      schemaVersion: 2,
      id: "g_b4_manual",
      name: "B4 handbook",
      profileTags: [],
      version: 1,
      maxLoopCount: 5,
      blackboard: {},
      nodes: {},
      edges: {},
    });
    const sink = new InMemoryProposalSink();
    const tools = buildCopilotTools({ graphId: "g_b4_manual", store, prefabs, sink });
    const listPrefabs = tools.find((tool) => tool.name === "list_prefabs")!;

    const sourceManual = parseToolText(
      await listPrefabs.execute("c1", { prefabId: "builtin:source-text" }, undefined, undefined, {} as never),
    ) as { ports: { inputs: Array<{ id: string }>; outputs: Array<{ id: string; dataType: string }> } };
    assert.deepEqual(sourceManual.ports.inputs, []);
    assert.equal(sourceManual.ports.outputs.length, 1);
    assert.equal(sourceManual.ports.outputs[0]!.id, "required", "source 默认输出口必须是 required");
    assert.equal(sourceManual.ports.outputs[0]!.dataType, "text");

    const mediaManual = parseToolText(
      await listPrefabs.execute("c2", { prefabId: "builtin:source-media" }, undefined, undefined, {} as never),
    ) as { ports: { outputs: Array<{ id: string; dataType: string }> } };
    assert.equal(mediaManual.ports.outputs[0]!.id, "required");
    assert.equal(mediaManual.ports.outputs[0]!.dataType, "image", "source.mode=media 的默认输出类型应为 image");

    const sinkManual = parseToolText(
      await listPrefabs.execute("c3", { prefabId: "builtin:sink-artifact" }, undefined, undefined, {} as never),
    ) as { ports: { inputs: Array<{ id: string; dataType: string }>; outputs: Array<{ id: string }> } };
    assert.equal(sinkManual.ports.inputs.length, 1);
    assert.equal(sinkManual.ports.inputs[0]!.id, "in", "sink 默认输入口必须是 in");
    assert.deepEqual(sinkManual.ports.outputs, []);

    // 显式自定义端口（布线件）保持原手册语义，不被 boundary 默认逻辑改写。
    const rerouteManual = parseToolText(
      await listPrefabs.execute("c4", { prefabId: "builtin:wiring-reroute" }, undefined, undefined, {} as never),
    ) as { ports: { inputs: Array<{ id: string }>; outputs: Array<{ id: string }> } };
    assert.equal(rerouteManual.ports.inputs[0]!.id, "in");
    assert.equal(rerouteManual.ports.outputs[0]!.id, "out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});