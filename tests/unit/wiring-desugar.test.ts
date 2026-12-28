import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphTopologyDef, NodeInstanceDef } from "@calcite/contract";
import {
  CHAMBER_INPUT_BUS_UID,
  CHAMBER_OUTPUT_BUS_UID,
  compileChamberForExecution,
  compileGraphV2,
  createEmptyChamber,
  desugarWiringTopology,
  diagnoseGraphV2,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

function withRegistry(fn: (prefabs: PrefabRegistry) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "calcite-wiring-test-"));
  try {
    const reg = new PrefabRegistry({ workspaceDir: dir });
    fn(reg);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function baseGraph(
  nodes: Record<string, NodeInstanceDef>,
  edges: GraphTopologyDef["edges"],
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id: "g_wiring_test",
    name: "布线测试图",
    version: 1,
    profileTags: [],
    nodes,
    edges,
    blackboard: {},
    maxLoopCount: 3,
  };
}

test("transparently stitches multi-hop reroute -> hub -> relay_in ~~> relay_out fan-out without leaking wiring nodes", () => {
  withRegistry((prefabs) => {
    const graph = baseGraph(
      {
        src_text: {
          uid: "src_text",
          primitive: "source",
          prefabId: "builtin:source-text",
          overrides: { label: "剧情文案", source: { active: true, supply: "infinite", mode: "text", defaultContent: "A" } },
          lifecycle: "active",
          execMode: "active",
        },
        src_img: {
          uid: "src_img",
          primitive: "source",
          prefabId: "builtin:source-media",
          overrides: { label: "主参考图", source: { active: true, supply: "infinite", mode: "media", defaultContent: "B" } },
          lifecycle: "active",
          execMode: "active",
        },
        rr1: {
          uid: "rr1",
          primitive: "script",
          prefabId: "builtin:wiring-reroute",
          overrides: { label: "线头 1", wiring: { kind: "reroute" } },
          lifecycle: "active",
          execMode: "active",
        },
        hub1: {
          uid: "hub1",
          primitive: "script",
          prefabId: "builtin:wiring-hub",
          overrides: {
            label: "排线盒",
            wiring: {
              kind: "hub",
              channels: [
                { id: "ch_1", label: "剧情文案", dataType: "text" },
                { id: "ch_2", label: "主参考图", dataType: "image" },
              ],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        rin: {
          uid: "rin",
          primitive: "script",
          prefabId: "builtin:wiring-relay-in",
          overrides: {
            label: "素材总线",
            wiring: {
              kind: "relay_in",
              groupId: "g_assets",
              groupName: "素材总线",
              channels: [
                { id: "ch_1", label: "剧情文案", dataType: "text" },
                { id: "ch_2", label: "主参考图", dataType: "image" },
              ],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        rout_a: {
          uid: "rout_a",
          primitive: "script",
          prefabId: "builtin:wiring-relay-out",
          overrides: {
            label: "素材总线",
            wiring: {
              kind: "relay_out",
              groupId: "g_assets",
              groupName: "素材总线",
              channels: [
                { id: "ch_1", label: "剧情文案", dataType: "text" },
                { id: "ch_2", label: "主参考图", dataType: "image" },
              ],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        rout_b: {
          uid: "rout_b",
          primitive: "script",
          prefabId: "builtin:wiring-relay-out",
          overrides: {
            label: "素材总线",
            wiring: {
              kind: "relay_out",
              groupId: "g_assets",
              groupName: "素材总线",
              channels: [
                { id: "ch_1", label: "剧情文案", dataType: "text" },
                { id: "ch_2", label: "主参考图", dataType: "image" },
              ],
            },
          },
          lifecycle: "active",
          execMode: "active",
        },
        worker_a: {
          uid: "worker_a",
          primitive: "worker",
          prefabId: "builtin:engineer",
          overrides: { label: "分镜师" },
          lifecycle: "active",
          execMode: "active",
        },
        worker_b: {
          uid: "worker_b",
          primitive: "worker",
          prefabId: "builtin:engineer",
          overrides: { label: "修图师" },
          lifecycle: "active",
          execMode: "active",
        },
      },
      {
        e1: { id: "e1", from: "src_text", to: "rr1", toPort: "in", kind: "required", enabled: true },
        e2: { id: "e2", from: "rr1", to: "hub1", fromPort: "out", toPort: "ch_1", kind: "required", enabled: true },
        e3: { id: "e3", from: "src_img", to: "hub1", toPort: "ch_2", kind: "required", enabled: true },
        e4: { id: "e4", from: "hub1", to: "rin", fromPort: "ch_1", toPort: "ch_1", kind: "required", enabled: true },
        e5: { id: "e5", from: "hub1", to: "rin", fromPort: "ch_2", toPort: "ch_2", kind: "required", enabled: true },
        e6: { id: "e6", from: "rout_a", to: "worker_a", fromPort: "ch_1", toPort: "in", kind: "required", enabled: true },
        e7: { id: "e7", from: "rout_b", to: "worker_b", fromPort: "ch_2", toPort: "ref_img", kind: "required", enabled: true },
      },
    );

    const desugared = desugarWiringTopology(graph, prefabs);
    assert.equal(desugared.hadWiring, true);
    assert.equal(desugared.diagnostics.filter((d) => d.severity === "error").length, 0);

    const plan = compileGraphV2(graph, prefabs);
    assert.deepEqual(Object.keys(plan.nodes).sort(), ["src_img", "src_text", "worker_a", "worker_b"]);

    const pairs = Object.values(plan.edges)
      .map((e) => `${e.from}->${e.to}:${e.toPort ?? ""}`)
      .sort();
    assert.deepEqual(pairs, ["src_img->worker_b:ref_img", "src_text->worker_a:in"]);
  });
});

test("preserves reject edge semantics from judge across relay boxes and detects hidden wireless required cycles", () => {
  withRegistry((prefabs) => {
    const validRejectGraph = baseGraph(
      {
        src: { uid: "src", primitive: "source", prefabId: "builtin:source-task", overrides: {}, lifecycle: "active", execMode: "active" },
        w: { uid: "w", primitive: "worker", prefabId: "builtin:engineer", overrides: {}, lifecycle: "active", execMode: "active" },
        j: { uid: "j", primitive: "judge", prefabId: "builtin:inspector", overrides: {}, lifecycle: "active", execMode: "active" },
        rin: {
          uid: "rin",
          primitive: "script",
          prefabId: "builtin:wiring-relay-in",
          overrides: { wiring: { kind: "relay_in", groupId: "g_rej", groupName: "打回线", channels: [{ id: "ch_1", label: "打回", dataType: "text" }] } },
          lifecycle: "active",
          execMode: "active",
        },
        rout: {
          uid: "rout",
          primitive: "script",
          prefabId: "builtin:wiring-relay-out",
          overrides: { wiring: { kind: "relay_out", groupId: "g_rej", groupName: "打回线", channels: [{ id: "ch_1", label: "打回", dataType: "text" }] } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      {
        e1: { id: "e1", from: "src", to: "w", kind: "required", enabled: true },
        e2: { id: "e2", from: "w", to: "j", kind: "required", enabled: true },
        e3: { id: "e3", from: "j", to: "rin", toPort: "ch_1", kind: "reject", enabled: true },
        e4: { id: "e4", from: "rout", to: "w", fromPort: "ch_1", kind: "required", enabled: true },
      },
    );
    const plan = compileGraphV2(validRejectGraph, prefabs);
    const stitchedReject = Object.values(plan.edges).find((e) => e.from === "j" && e.to === "w");
    assert.equal(stitchedReject?.kind, "reject");

    const cyclicGraph = baseGraph(
      {
        w: { uid: "w", primitive: "worker", prefabId: "builtin:engineer", overrides: {}, lifecycle: "active", execMode: "active" },
        rin: {
          uid: "rin",
          primitive: "script",
          prefabId: "builtin:wiring-relay-in",
          overrides: { wiring: { kind: "relay_in", groupId: "g_loop", groupName: "环", channels: [{ id: "ch_1", label: "回传", dataType: "text" }] } },
          lifecycle: "active",
          execMode: "active",
        },
        rout: {
          uid: "rout",
          primitive: "script",
          prefabId: "builtin:wiring-relay-out",
          overrides: { wiring: { kind: "relay_out", groupId: "g_loop", groupName: "环", channels: [{ id: "ch_1", label: "回传", dataType: "text" }] } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      {
        e1: { id: "e1", from: "w", to: "rin", toPort: "ch_1", kind: "required", enabled: true },
        e2: { id: "e2", from: "rout", to: "w", fromPort: "ch_1", kind: "required", enabled: true },
      },
    );
    const diags = diagnoseGraphV2(cyclicGraph, prefabs);
    assert.equal(
      diags.some((d) => d.severity === "error" && (d.code === "E01_self_loop" || d.code === "E03_required_cycle")),
      true,
    );
  });
});

test("reports W08 for orphan relay_out and E14 for pure wiring loop", () => {
  withRegistry((prefabs) => {
    const graph = baseGraph(
      {
        orphan_out: {
          uid: "orphan_out",
          primitive: "script",
          prefabId: "builtin:wiring-relay-out",
          overrides: { wiring: { kind: "relay_out", groupId: "g_missing", groupName: "失联组", channels: [] } },
          lifecycle: "active",
          execMode: "active",
        },
        rr_a: {
          uid: "rr_a",
          primitive: "script",
          prefabId: "builtin:wiring-reroute",
          overrides: { wiring: { kind: "reroute" } },
          lifecycle: "active",
          execMode: "active",
        },
        rr_b: {
          uid: "rr_b",
          primitive: "script",
          prefabId: "builtin:wiring-reroute",
          overrides: { wiring: { kind: "reroute" } },
          lifecycle: "active",
          execMode: "active",
        },
      },
      {
        loop1: { id: "loop1", from: "rr_a", to: "rr_b", kind: "required", enabled: true },
        loop2: { id: "loop2", from: "rr_b", to: "rr_a", kind: "required", enabled: true },
      },
    );
    const diags = diagnoseGraphV2(graph, prefabs);
    assert.equal(diags.some((d) => d.code === "W08_wiring_orphan_relay_out"), true);
    assert.equal(diags.some((d) => d.code === "E14_wiring_cycle" && d.severity === "error"), true);
  });
});

test("supports relay boxes inside a chamber subgraph transparently during compileChamberForExecution", () => {
  const empty = createEmptyChamber({
    id: "ch_test",
    name: "室内布线测试",
    inputs: [{ id: "in_1", label: "主输入", dataType: "text", role: "required" }],
    outputs: [{ id: "out_1", label: "主输出", dataType: "text", role: "normal" }],
  });
  const inline = empty.inlineGraph;
  inline.nodes["rin"] = {
    uid: "rin",
    primitive: "script",
    prefabId: "builtin:wiring-relay-in",
    overrides: { wiring: { kind: "relay_in", groupId: "g_in", groupName: "室内线", channels: [{ id: "c1", label: "主输入", dataType: "text" }] } },
    lifecycle: "active",
    execMode: "active",
  };
  inline.nodes["rout"] = {
    uid: "rout",
    primitive: "script",
    prefabId: "builtin:wiring-relay-out",
    overrides: { wiring: { kind: "relay_out", groupId: "g_in", groupName: "室内线", channels: [{ id: "c1", label: "主输入", dataType: "text" }] } },
    lifecycle: "active",
    execMode: "active",
  };
  inline.nodes["w_inner"] = {
    uid: "w_inner",
    primitive: "worker",
    prefabId: "builtin:engineer",
    overrides: { label: "室内工程师" },
    lifecycle: "active",
    execMode: "active",
  };
  inline.edges["e_in"] = { id: "e_in", from: CHAMBER_INPUT_BUS_UID, fromPort: "in_1", to: "rin", toPort: "c1", kind: "required", enabled: true };
  inline.edges["e_mid"] = { id: "e_mid", from: "rout", fromPort: "c1", to: "w_inner", toPort: "in", kind: "required", enabled: true };
  inline.edges["e_out"] = { id: "e_out", from: "w_inner", to: CHAMBER_OUTPUT_BUS_UID, toPort: "out_1", kind: "required", enabled: true };

  const compiled = compileChamberForExecution({
    chamberUid: "ch_test",
    inlineGraph: inline,
    outerPortInputs: { in_1: { content: "hello" } },
  });
  assert.deepEqual(compiled.activeInputPinIds, ["in_1"]);
  assert.deepEqual(compiled.outputPinSourceMap["out_1"], [{ fromNodeUid: "w_inner" }]);
  assert.equal(compiled.topology.nodes["rin"], undefined);
  assert.equal(compiled.topology.nodes["rout"], undefined);
  assert.equal(Object.values(compiled.topology.edges).some((e) => e.from.includes("in_1") && e.to === "w_inner"), true);
});
