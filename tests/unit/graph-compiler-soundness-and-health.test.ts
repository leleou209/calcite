/**
 * Wave 2B (`v0.9.0`) · Track W2-1 — Graph Compiler Soundness & Health Regression Suite.
 *
 * Covers every soundness fix from the Wave 2A audit (#337 / #342):
 * 1. `param:<key>` parameter socket resolution in `W_port_unresolved` (valid = 0 warnings, typo = warning);
 * 2. `desugarWiringTopology`: `edge.transform` preservation + deterministic canonical virtual edge IDs;
 * 3. Recursive nested chamber (`inlineGraph`) diagnostics (`E03` / `E09` / `E13` / `E14`) without bus-rail noise;
 * 4. `graphValidate` (`graph.validate` RPC) passing `loadSubgraph` to detect cross-graph `E12_subgraph_cycle`;
 * 5. Accurate `fanout` diagnostics (valid `workerPrefabId` = 0 warnings, missing = `fanout_not_implemented_v2`, unknown = `fanout_unknown_worker_prefab`);
 * 6. Unresolved `{{...}}` template placeholder warnings (`W_unresolved_template_var`) & `rule_router` invalid RegExp guard (compile + runtime).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EdgeDefV2, GraphTopologyDef, NodeInstanceDef } from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  GraphPackageStore,
  compileGraphV2,
  createEmptyChamber,
  desugarWiringTopology,
  diagnoseGraphV2,
} from "@calcite/graph";
import { ScriptNodeExecutor } from "@calcite/node-agent";
import { PrefabRegistry } from "@calcite/prefab";
import { graphValidate } from "../../apps/daemon/src/modules/runs/graph-archive-ops.ts";
import type { RunControllerHost } from "../../apps/daemon/src/modules/runs/run-types.ts";

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNode(
  prefabs: PrefabRegistry,
  uid: string,
  prefabId: string,
  overrides: Record<string, unknown> = {},
): NodeInstanceDef {
  const pf = prefabs.get(prefabId);
  assert.ok(pf, `prefab ${prefabId} must exist`);
  return {
    uid,
    prefabId,
    primitive: pf.primitive,
    overrides: overrides as NodeInstanceDef["overrides"],
    lifecycle: "active",
    execMode: "active",
  };
}

function makeTopo(
  id: string,
  nodes: Record<string, NodeInstanceDef>,
  edges: Record<string, EdgeDefV2>,
  blackboard: GraphTopologyDef["blackboard"] = {},
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard,
    nodes,
    edges,
  };
}

test("W2-1(1) param:<key> 参数槽：合法 exposedControls 槽位零告警，未声明 param:<typo> 触发 W_port_unresolved", () => {
  const ws = tmpDir("calcite-w21-param-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const validTopo = makeTopo(
      "g-param-ok",
      {
        src: makeNode(prefabs, "src", "builtin:source-text"),
        img: makeNode(prefabs, "img", "builtin:media-image", {
          exposedControls: [
            { key: "aspectRatio", label: "画幅", kind: "string", bindPath: "mediaGen.aspectRatio", defaultValue: "16:9" },
          ],
        }),
      },
      {
        e1: { id: "e1", from: "src", to: "img", toPort: "param:aspectRatio", kind: "required", enabled: true },
      },
    );
    const okDiags = diagnoseGraphV2(validTopo, prefabs);
    assert.deepEqual(
      okDiags.filter((d) => d.code === "W_port_unresolved"),
      [],
      "合法 param:<key> 槽位绝不应误报 W_port_unresolved",
    );

    const typoTopo = makeTopo(
      "g-param-typo",
      validTopo.nodes,
      {
        e1: { id: "e1", from: "src", to: "img", toPort: "param:nonExistentParam", kind: "required", enabled: true },
      },
    );
    const typoWarns = diagnoseGraphV2(typoTopo, prefabs).filter((d) => d.code === "W_port_unresolved");
    assert.equal(typoWarns.length, 1);
    assert.match(typoWarns[0]!.message, /nonExistentParam/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W2-1(2) wiring.ts desugarWiringTopology：透传 edge.transform 且虚拟边 ID 确定性不受无关布线增删影响", () => {
  const ws = tmpDir("calcite-w21-wiring-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const baseNodes: Record<string, NodeInstanceDef> = {
      src: makeNode(prefabs, "src", "builtin:source-text"),
      rr: makeNode(prefabs, "rr", "builtin:wiring-reroute", { wiring: { kind: "reroute" } }),
      dst: makeNode(prefabs, "dst", "builtin:engineer"),
    };
    const baseEdges: Record<string, EdgeDefV2> = {
      e_in: {
        id: "e_in",
        from: "src",
        to: "rr",
        kind: "required",
        enabled: true,
        transform: { jsonPath: "scenes[0].prompt", template: "SHOT: {{value}}", pickAttachments: "image" },
      },
      e_out: {
        id: "e_out",
        from: "rr",
        to: "dst",
        kind: "required",
        enabled: true,
      },
    };
    const res1 = desugarWiringTopology(makeTopo("g-wire-1", baseNodes, baseEdges), prefabs);
    const vEdges1 = Object.values(res1.topology.edges);
    assert.equal(vEdges1.length, 1);
    const v1 = vEdges1[0]!;
    assert.equal(v1.from, "src");
    assert.equal(v1.to, "dst");
    assert.deepEqual(v1.transform, {
      jsonPath: "scenes[0].prompt",
      template: "SHOT: {{value}}",
      pickAttachments: "image",
    });

    // 在前面额外插入一个完全无关的 src0 -> rr0 -> dst0 走线：原 src -> dst 虚拟边 ID 必须字节级保持不变
    const expandedNodes: Record<string, NodeInstanceDef> = {
      a_src0: makeNode(prefabs, "a_src0", "builtin:source-text"),
      a_rr0: makeNode(prefabs, "a_rr0", "builtin:wiring-reroute", { wiring: { kind: "reroute" } }),
      a_dst0: makeNode(prefabs, "a_dst0", "builtin:engineer"),
      ...baseNodes,
    };
    const expandedEdges: Record<string, EdgeDefV2> = {
      a_e0: { id: "a_e0", from: "a_src0", to: "a_rr0", kind: "required", enabled: true },
      a_e1: { id: "a_e1", from: "a_rr0", to: "a_dst0", kind: "required", enabled: true },
      ...baseEdges,
    };
    const res2 = desugarWiringTopology(makeTopo("g-wire-2", expandedNodes, expandedEdges), prefabs);
    const matched = Object.values(res2.topology.edges).find((e) => e.from === "src" && e.to === "dst");
    assert.ok(matched);
    assert.equal(matched.id, v1.id, "新增无关布线绝不得漂移已有虚拟边 ID");
    assert.deepEqual(matched.transform, v1.transform);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W2-1(3) 嵌套室节点（chamber inlineGraph）递归诊断：检出内部 E03/E09/E13 且不误报空总排告警", () => {
  const ws = tmpDir("calcite-w21-chamber-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });

    // (A) 干净空室节点：0 error 且无 __chamber_in__ / __chamber_out__ 孤立告警
    const emptyChamber = createEmptyChamber({ id: "ch_clean_inline", name: "Clean" });
    const cleanRoot = makeTopo(
      "g-ch-clean",
      {
        src: makeNode(prefabs, "src", "builtin:source-text"),
        ch: makeNode(prefabs, "ch", "builtin:chamber", {
          ports: emptyChamber.ports,
          subgraph: { mode: "chamber", targetGraphId: "ch_clean", inputMap: {}, outputMap: {}, inlineGraph: emptyChamber.inlineGraph },
        }),
        sink: makeNode(prefabs, "sink", "builtin:sink-artifact"),
      },
      {
        e1: { id: "e1", from: "src", to: "ch", kind: "required", enabled: true },
        e2: { id: "e2", from: "ch", to: "sink", kind: "required", enabled: true },
      },
    );
    const cleanDiags = diagnoseGraphV2(cleanRoot, prefabs);
    assert.deepEqual(cleanDiags.filter((d) => d.severity === "error"), []);
    assert.equal(
      cleanDiags.some((d) => d.nodeId?.includes(CHAMBER_INPUT_BUS_UID) || d.nodeId?.includes(CHAMBER_OUTPUT_BUS_UID)),
      false,
    );

    // (B) 内部含 required 成环（E03）+ 缺失预制件（E09）+ 未声明黑板键（E13）的嵌套室节点：根图编译期必拦截
    const brokenInline = makeTopo(
      "ch_broken_inline",
      {
        ...emptyChamber.inlineGraph.nodes,
        a: makeNode(prefabs, "a", "builtin:engineer", { blackboardReads: ["missing_bb_slot"] }),
        b: makeNode(prefabs, "b", "builtin:engineer"),
        ghost: {
          uid: "ghost",
          prefabId: "ws:does-not-exist",
          primitive: "worker",
          overrides: {},
          lifecycle: "active",
          execMode: "active",
        },
      },
      {
        e_ab: { id: "e_ab", from: "a", to: "b", kind: "required", enabled: true },
        e_ba: { id: "e_ba", from: "b", to: "a", kind: "required", enabled: true },
      },
    );
    const brokenRoot = makeTopo(
      "g-ch-broken",
      {
        ch: makeNode(prefabs, "ch", "builtin:chamber", {
          ports: emptyChamber.ports,
          subgraph: { mode: "chamber", targetGraphId: "ch_broken", inputMap: {}, outputMap: {}, inlineGraph: brokenInline },
        }),
      },
      {},
    );
    const diags = diagnoseGraphV2(brokenRoot, prefabs);
    const codes = new Set(diags.filter((d) => d.severity === "error").map((d) => d.code));
    assert.ok(codes.has("E03_required_cycle"), "必须检出室内部 required 成环 E03");
    assert.ok(codes.has("E09_missing_prefab"), "必须检出室内部缺失预制件 E09");
    assert.ok(codes.has("E13_unknown_blackboard_key"), "必须检出室内部未声明黑板键 E13");
    assert.throws(() => compileGraphV2(brokenRoot, prefabs), /E03_required_cycle/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W2-1(4) graphValidate（graph.validate RPC）：接入 loadSubgraph 实测检出跨图 E12_subgraph_cycle", () => {
  const ws = tmpDir("calcite-w21-e12-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    const packageStore = new GraphPackageStore(ws);

    const graphB = makeTopo(
      "graph-b",
      {
        sub_a: makeNode(prefabs, "sub_a", "builtin:chamber", {
          subgraph: { mode: "external", targetGraphId: "graph-a", inputMap: {}, outputMap: {} },
        }),
      },
      {},
    );
    const graphA = makeTopo(
      "graph-a",
      {
        sub_b: makeNode(prefabs, "sub_b", "builtin:chamber", {
          subgraph: { mode: "external", targetGraphId: "graph-b", inputMap: {}, outputMap: {} },
        }),
      },
      {},
    );
    packageStore.commitVersion(graphA);
    packageStore.commitVersion(graphB);

    const fakeHost = { d: { prefabs, packageStore } } as unknown as RunControllerHost;
    const validation = graphValidate(fakeHost, graphA);
    assert.equal(validation.ok, false);
    assert.ok(
      validation.diagnostics.some((d) => d.code === "E12_subgraph_cycle" && d.severity === "error"),
      `graphValidate 必须检出跨图递归环 E12，实际：${JSON.stringify(validation.diagnostics)}`,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("W2-1(5) fanout 诊断精确化 + 模板 {{...}} 未解析占位符检查 + rule_router 无效正则编译/运行双拦截", async () => {
  const ws = tmpDir("calcite-w21-fanout-tpl-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });

    // (A) fanout 三态精确区分
    const fanValid = makeTopo(
      "g-fan-ok",
      {
        w: makeNode(prefabs, "w", "builtin:engineer", {
          fanout: { workerPrefabId: "builtin:engineer", maxConcurrency: 3, join: "json" },
        }),
      },
      {},
    );
    const validFanDiags = diagnoseGraphV2(fanValid, prefabs);
    assert.equal(validFanDiags.some((d) => d.code === "fanout_not_implemented_v2"), false);
    assert.equal(validFanDiags.some((d) => d.code === "fanout_unknown_worker_prefab"), false);

    const fanMissing = makeTopo(
      "g-fan-missing",
      {
        w: makeNode(prefabs, "w", "builtin:engineer", {
          fanout: { workerPrefabId: "" },
        }),
      },
      {},
    );
    assert.ok(diagnoseGraphV2(fanMissing, prefabs).some((d) => d.code === "fanout_not_implemented_v2"));

    const fanUnknown = makeTopo(
      "g-fan-unknown",
      {
        w: makeNode(prefabs, "w", "builtin:engineer", {
          fanout: { workerPrefabId: "ws:nonexistent-worker" },
        }),
      },
      {},
    );
    assert.ok(diagnoseGraphV2(fanUnknown, prefabs).some((d) => d.code === "fanout_unknown_worker_prefab"));

    // (B) 模板 {{...}} 未解析占位符告警 vs 合法引用零误报
    const tplTopo = makeTopo(
      "g-tpl",
      {
        src: makeNode(prefabs, "src", "builtin:source-text"),
        w1: makeNode(prefabs, "w1", "builtin:engineer", {
          persona: "Valid: {{blackboard.topic}} {{src.output}} {{myLocal}} | Bad: {{blackboard.typoSlot}} {{ghostNode.output}}",
          exposedControls: [{ key: "myLocal", label: "本地参", kind: "string", defaultValue: "ok" }],
        }),
      },
      {
        e1: {
          id: "e1",
          from: "src",
          to: "w1",
          kind: "required",
          enabled: true,
          transform: { template: "{{value}} / {{blackboard.missingEdgeBb}}" },
        },
      },
      { topic: { key: "topic", title: "主题", valueType: "markdown", initialValue: "calcite" } },
    );
    const tplWarns = diagnoseGraphV2(tplTopo, prefabs).filter((d) => d.code === "W_unresolved_template_var");
    assert.equal(tplWarns.length, 3, `应精准命中 3 处未解析占位符，实际：${JSON.stringify(tplWarns)}`);
    assert.ok(tplWarns.some((d) => d.message.includes("typoSlot")));
    assert.ok(tplWarns.some((d) => d.message.includes("ghostNode")));
    assert.ok(tplWarns.some((d) => d.message.includes("missingEdgeBb")));

    // (C) rule_router 非法正则：编译期 E_invalid_rule_router_regex + 运行期可读本地化错误
    const badRegexTopo = makeTopo(
      "g-regex",
      {
        r1: makeNode(prefabs, "r1", "builtin:sys-rule-router", {
          script: {
            runtime: "system",
            command: "",
            systemOp: "rule_router",
            systemParams: { mode: "regex", pattern: "[unclosed(" },
          },
        }),
      },
      {},
    );
    const regexDiags = diagnoseGraphV2(badRegexTopo, prefabs);
    assert.ok(
      regexDiags.some((d) => d.code === "E_invalid_rule_router_regex" && d.severity === "error"),
      "rule_router 非法正则必须在编译期阻断",
    );

    // 即使绕过诊断直接调用 ScriptNodeExecutor，运行时也不得抛出未捕获 SyntaxError
    const validPlanNode = compileGraphV2(
      makeTopo(
        "g-regex-rt",
        {
          r1: makeNode(prefabs, "r1", "builtin:sys-rule-router", {
            script: {
              runtime: "system",
              command: "",
              systemOp: "rule_router",
              systemParams: { mode: "regex", pattern: "ok" },
            },
          }),
        },
        {},
      ),
      prefabs,
    ).nodes.r1!;
    validPlanNode.config.script!.systemParams!.pattern = "[unclosed(";
    const exec = new ScriptNodeExecutor(validPlanNode, { runId: "r-bad-re" });
    const res = await exec.execute({
      node: validPlanNode,
      input: "hello",
      entry: 1,
      blackboardSlice: {},
      cwd: ws,
    });
    assert.ok(res.error && res.error.includes("规则路由正则无效"), `期望可读错误，实际：${res.error}`);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
