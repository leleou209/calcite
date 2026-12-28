/**
 * B4 回归：AI 提案边写入不存在的 fromPort/toPort（text / artifact）时，
 * buildFlowGraph 必须回落到节点真实端口（source→required，sink→in），
 * 否则 ReactFlow 找不到锚点会丢弃整条边；自定义有效端口不得被误改。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFlowGraph,
  resolveEdgeSourceHandle,
  resolveEdgeTargetHandle,
} from "../lib/flow-graph.ts";
import type { NodeInstance, Topology } from "../types.ts";

function boundaryTopology(): Topology {
  return {
    schemaVersion: 2,
    id: "g_b4_port_fallback",
    name: "B4 端口回落",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      n_src: {
        uid: "n_src",
        primitive: "source",
        prefabId: "builtin:source-text",
        overrides: { source: { mode: "text", active: true } },
        lifecycle: "active",
        execMode: "active",
      },
      n_eng: {
        uid: "n_eng",
        primitive: "worker",
        overrides: {
          label: "工程师",
          ports: {
            outputs: [{ id: "json_out", label: "JSON 产物", dataType: "json", role: "normal" }],
          },
        },
        lifecycle: "active",
        execMode: "active",
      },
      n_snk: {
        uid: "n_snk",
        primitive: "sink",
        prefabId: "builtin:sink-artifact",
        overrides: { sink: { outputPath: "out.md" } },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e_ai_source: {
        id: "e_ai_source",
        from: "n_src",
        to: "n_eng",
        fromPort: "text",
        kind: "required",
        enabled: true,
      },
      e_ai_sink: {
        id: "e_ai_sink",
        from: "n_eng",
        to: "n_snk",
        toPort: "artifact",
        kind: "required",
        enabled: true,
      },
      e_custom: {
        id: "e_custom",
        from: "n_eng",
        to: "n_snk",
        fromPort: "json_out",
        toPort: "in",
        kind: "required",
        enabled: true,
      },
    },
  };
}

test("B4 buildFlowGraph：source-text 非法 fromPort 'text' 回落 required，sink-artifact 非法 toPort 'artifact' 回落 in", () => {
  const built = buildFlowGraph({ topology: boundaryTopology(), prefabs: [], mode: "studio" });
  const sourceEdge = built.edges.find((edge) => edge.id === "e_ai_source");
  const sinkEdge = built.edges.find((edge) => edge.id === "e_ai_sink");
  assert.ok(sourceEdge, "AI 写入的 source 边必须渲染（不得被 ReactFlow 丢弃）");
  assert.ok(sinkEdge, "AI 写入的 sink 边必须渲染（不得被 ReactFlow 丢弃）");
  assert.equal(sourceEdge.sourceHandle, "required", "fromPort=text 不在 source-text 真实输出口，应回落 required");
  assert.equal(sourceEdge.targetHandle, "in", "普通 worker 目标默认输入口为 in");
  assert.equal(sinkEdge.targetHandle, "in", "toPort=artifact 不在 sink-artifact 真实输入口，应回落 in");
  assert.equal(sinkEdge.sourceHandle, "json_out", "无显式 fromPort 的 required 边按语义角色匹配自定义 normal 输出口");
});

test("B4 buildFlowGraph：自定义有效端口 json_out / in 原样保留，不被边界回落逻辑误改", () => {
  const built = buildFlowGraph({ topology: boundaryTopology(), prefabs: [], mode: "studio" });
  const customEdge = built.edges.find((edge) => edge.id === "e_custom");
  assert.ok(customEdge);
  assert.equal(customEdge.sourceHandle, "json_out");
  assert.equal(customEdge.targetHandle, "in");
});

test("B4 resolveEdgeSourceHandle / resolveEdgeTargetHandle：显式端口存在性校验与角色回落", () => {
  const topo = boundaryTopology();
  const src = topo.nodes.n_src;
  const eng = topo.nodes.n_eng;
  const snk = topo.nodes.n_snk;

  // source-text 无自定义 outputs，但真实 sources 仍有默认 required。
  assert.equal(
    resolveEdgeSourceHandle({ from: "n_src", fromPort: "text", kind: "required" }, src, "source"),
    "required",
  );
  assert.equal(
    resolveEdgeSourceHandle({ from: "n_src", fromPort: "required", kind: "required" }, src, "source"),
    "required",
  );
  // 自定义有效输出口保持原语义。
  assert.equal(
    resolveEdgeSourceHandle({ from: "n_eng", fromPort: "json_out", kind: "required" }, eng, "worker", eng.overrides.ports),
    "json_out",
  );

  // sink-artifact 默认只有 in：artifact 必须回落。
  assert.equal(
    resolveEdgeTargetHandle(snk, "sink", undefined, "artifact"),
    "in",
  );
  assert.equal(resolveEdgeTargetHandle(snk, "sink", undefined, "in"), "in");
  // 自定义有效输入端保持原语义。
  const customTarget: NodeInstance = {
    uid: "n_target",
    primitive: "worker",
    overrides: { ports: { inputs: [{ id: "json_in", label: "JSON 输入", dataType: "json" }] } },
    lifecycle: "active",
    execMode: "active",
  };
  assert.equal(
    resolveEdgeTargetHandle(customTarget, "worker", customTarget.overrides.ports, "json_in"),
    "json_in",
  );
  assert.equal(
    resolveEdgeTargetHandle(customTarget, "worker", customTarget.overrides.ports, "artifact"),
    "json_in",
    "无效 toPort 回落到目标首个有效输入口",
  );
});

test("B4 judge 语义保持：pass / reject / error 真实输出口仍被采用", () => {
  const judge: NodeInstance = {
    uid: "n_judge",
    primitive: "judge",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  assert.equal(
    resolveEdgeSourceHandle({ from: "n_judge", fromPort: "pass", kind: "required" }, judge, "judge"),
    "pass",
  );
  assert.equal(
    resolveEdgeSourceHandle({ from: "n_judge", fromPort: "reject", kind: "reject" }, judge, "judge"),
    "reject",
  );
  assert.equal(
    resolveEdgeSourceHandle({ from: "n_judge", fromPort: "error", kind: "error" }, judge, "judge"),
    "error",
  );
  assert.equal(
    resolveEdgeSourceHandle({ from: "n_judge", fromPort: "bogus", kind: "reject" }, judge, "judge"),
    "reject",
    "无效显式端口按边语义角色回落到 reject",
  );
});