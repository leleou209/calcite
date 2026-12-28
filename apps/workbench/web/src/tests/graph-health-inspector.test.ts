import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  buildGraphHealthAiSummary,
  collectSafeAutoFixOps,
  inspectGraphHealth,
} from "../lib/graph-health-inspector.ts";
import { applyOpsToTopology } from "../lib/graph-ops.ts";
import type { EdgeDef, NodeInstance, Prefab, Topology } from "../types.ts";

const PREFABS: Prefab[] = [
  {
    id: "builtin:source-text",
    name: "Text Source",
    description: "",
    category: "input",
    icon: "file-text",
    primitive: "source",
    version: 1,
    defaults: { label: "输入源", joinPolicy: "AND", toolMode: "none", tools: [] },
  },
  {
    id: "builtin:engineer",
    name: "Engineer",
    description: "",
    category: "agent",
    icon: "bot",
    primitive: "worker",
    version: 1,
    defaults: { label: "工程师", joinPolicy: "AND", toolMode: "readonly", tools: [] },
  },
  {
    id: "builtin:sys-rule-router",
    name: "Rule Router",
    description: "",
    category: "control",
    icon: "split",
    primitive: "script",
    version: 1,
    defaults: { label: "规则路由", joinPolicy: "AND", toolMode: "none", tools: [] },
  },
  {
    id: "builtin:sticky-note",
    name: "Sticky Note",
    description: "",
    category: "annotation",
    icon: "sticky-note",
    primitive: "source",
    version: 1,
    defaults: { label: "备注", toolMode: "none", tools: [] },
  },
];

function mkNode(uid: string, prefabId: string, overrides: NodeInstance["overrides"] = {}): NodeInstance {
  const pf = PREFABS.find((p) => p.id === prefabId);
  return {
    uid,
    prefabId,
    primitive: pf?.primitive ?? "worker",
    overrides,
    lifecycle: "active",
    execMode: "active",
  };
}

function mkTopo(
  nodes: Record<string, NodeInstance>,
  edges: Record<string, EdgeDef>,
  blackboard: Topology["blackboard"] = {},
): Topology {
  return {
    schemaVersion: 2,
    id: "g-health",
    name: "体检测试图",
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard,
    nodes,
    edges,
  };
}

test("null topology & healthy graph return score 100 and status healthy", () => {
  const empty = inspectGraphHealth({ topology: null, prefabs: PREFABS });
  assert.equal(empty.score, 100);
  assert.equal(empty.status, "healthy");
  assert.equal(empty.items.length, 0);

  const healthy = mkTopo(
    {
      src: mkNode("src", "builtin:source-text"),
      w1: mkNode("w1", "builtin:engineer", {
        persona: "Read {{blackboard.topic}} {{src.output}} {{myVar}} {{input}}",
        blackboardReads: ["topic"],
        exposedControls: [{ key: "myVar", label: "局部参", type: "text", defaultValue: "ok" }],
      }),
      note: mkNode("note", "builtin:sticky-note"),
    },
    { e1: { id: "e1", from: "src", to: "w1", kind: "required", enabled: true } },
    { topic: { key: "topic", title: "主题", valueType: "markdown" } },
  );
  const rep = inspectGraphHealth({ topology: healthy, prefabs: PREFABS });
  assert.equal(rep.score, 100);
  assert.equal(rep.status, "healthy");
  assert.equal(rep.items.length, 0, "合法占位符与备注节点不得触发任何告警");
});

test("detects all 8 client-side checks with exact codes and excludes non-cycle tail nodes", () => {
  const topo = mkTopo(
    {
      a: mkNode("a", "builtin:engineer", {
        blackboardReads: ["missing_bb"],
        blackboardWrites: ["missing_bb"],
        stateBinding: { messagesKey: "messages" },
        persona: "Bad {{blackboard.typo_bb}} and {{ghost.output}}",
      }),
      b: mkNode("b", "builtin:engineer"),
      tail: mkNode("tail", "builtin:engineer"),
      badPf: mkNode("badPf", "ws:missing-prefab"),
      router: mkNode("router", "builtin:sys-rule-router", {
        script: { runtime: "system", command: "", systemOp: "rule_router", systemParams: { mode: "regex", pattern: "[unclosed(" } },
      }),
      lonely: mkNode("lonely", "builtin:engineer"),
      archived: { ...mkNode("archived", "builtin:engineer"), lifecycle: "archived" },
    },
    {
      e_self: { id: "e_self", from: "a", to: "a", kind: "required", enabled: true },
      e_dang: { id: "e_dang", from: "a", to: "archived", kind: "required", enabled: true },
      e_ab: { id: "e_ab", from: "a", to: "b", kind: "required", enabled: true },
      e_ba: { id: "e_ba", from: "b", to: "a", kind: "required", enabled: true },
      e_tail: { id: "e_tail", from: "b", to: "tail", kind: "required", enabled: true },
      e_pf: { id: "e_pf", from: "tail", to: "badPf", kind: "required", enabled: true },
      e_rt: { id: "e_rt", from: "badPf", to: "router", kind: "required", enabled: true },
    },
  );
  const rep = inspectGraphHealth({ topology: topo, prefabs: PREFABS });
  const byCode = (code: string) => rep.items.filter((i) => i.code === code);

  assert.equal(byCode("E01_self_loop").length, 1);
  assert.equal(byCode("E02_dangling_edge").length, 1);
  assert.deepEqual(
    byCode("E03_required_cycle").map((i) => i.nodeUid).sort(),
    ["a", "b"],
    "环下游尾节点 tail 不应误报为成环节点",
  );
  assert.equal(byCode("E09_unknown_prefab")[0]?.nodeUid, "badPf");
  assert.equal(byCode("E13_undeclared_blackboard").length, 2, "同节点重复读写 missing_bb 去重为 1 + messages 为 1");
  assert.equal(byCode("E_invalid_rule_router_regex")[0]?.nodeUid, "router");
  assert.equal(byCode("W_unresolved_template_var").length, 2);
  assert.equal(byCode("W_isolated_node")[0]?.nodeUid, "lonely");
  assert.equal(rep.status, "errors");
  assert.ok(rep.score < 40);
});

test("merges & deduplicates daemonDiagnostics and attaches safe auto-fixes for W_port_unresolved / E04_xor_deadlock", () => {
  const topo = mkTopo(
    {
      src: mkNode("src", "builtin:source-text"),
      merge: mkNode("merge", "builtin:engineer", { joinPolicy: "AND", blackboardReads: ["missing_k"] }),
    },
    {
      e_ok: { id: "e_ok", from: "src", to: "merge", fromPort: "bad_out", toPort: "bad_in", kind: "required", enabled: true },
    },
  );
  const rep = inspectGraphHealth({
    topology: topo,
    prefabs: PREFABS,
    daemonDiagnostics: [
      { code: "E13_unknown_blackboard_key", severity: "error", message: "dup bb", nodeId: "merge" },
      { code: "E12_subgraph_cycle", severity: "error", message: "cross-graph cycle A -> B -> A", nodeId: "merge" },
      { code: "W_port_unresolved", severity: "warning", message: "bad port", nodeId: "merge", edgeId: "e_ok" },
      { code: "E04_xor_deadlock", severity: "error", message: "xor deadlock", nodeUid: "merge" },
    ],
  });
  assert.equal(rep.items.filter((i) => i.code.startsWith("E13")).length, 1, "与客户端 E13 去重");
  assert.equal(rep.items.filter((i) => i.code === "E12_subgraph_cycle").length, 1);
  assert.equal(rep.items.find((i) => i.code === "W_port_unresolved")?.autoFix?.kind, "clear_unresolved_ports");
  assert.equal(rep.items.find((i) => i.code === "E04_xor_deadlock")?.autoFix?.kind, "fix_xor_join_policy");
});

test("collectSafeAutoFixOps deduplicates ops and applying them eliminates every fixable issue to score 100", () => {
  const topo = mkTopo(
    {
      src: mkNode("src", "builtin:source-text", { blackboardWrites: ["shared_slot"] }),
      w1: mkNode("w1", "builtin:engineer", { blackboardReads: ["shared_slot"], joinPolicy: "AND" }),
      gone: { ...mkNode("gone", "builtin:engineer"), lifecycle: "archived" },
    },
    {
      e_good: { id: "e_good", from: "src", to: "w1", fromPort: "ghost", toPort: "in", kind: "required", enabled: true },
      e_self: { id: "e_self", from: "src", to: "src", kind: "required", enabled: true },
      e_dang: { id: "e_dang", from: "w1", to: "gone", kind: "required", enabled: true },
    },
  );
  const before = inspectGraphHealth({
    topology: topo,
    prefabs: PREFABS,
    daemonDiagnostics: [
      { code: "W_port_unresolved", severity: "warning", message: "ghost port", nodeId: "w1", edgeId: "e_good" },
      { code: "W_port_unresolved", severity: "warning", message: "ghost port on self", nodeId: "src", edgeId: "e_self" },
      { code: "E04_xor_deadlock", severity: "error", message: "xor deadlock", nodeId: "w1" },
    ],
  });
  assert.ok(before.fixableCount >= 5);
  assert.ok(before.score < 50);

  const ops = collectSafeAutoFixOps(before.items);
  assert.equal(ops.filter((o) => o.op === "upsert_blackboard_slot").length, 1, "跨节点共享未声明黑板键仅生成 1 条 upsert");
  assert.equal(ops.filter((o) => o.op === "update_edge" && o.id === "e_self").length, 0, "已删除边不再生成冗余 update_edge");
  assert.equal(ops.filter((o) => o.op === "delete_edge").length, 2);

  const fixed = applyOpsToTopology(topo, ops, PREFABS);
  assert.equal(fixed.edges.e_good?.fromPort, "");
  assert.equal(fixed.edges.e_good?.toPort, "");
  assert.equal(fixed.nodes.w1?.overrides.joinPolicy, "XOR");
  assert.ok(fixed.blackboard.shared_slot);

  const after = inspectGraphHealth({ topology: fixed, prefabs: PREFABS });
  assert.equal(after.score, 100);
  assert.equal(after.status, "healthy");
  assert.equal(after.items.length, 0);
});

test("buildGraphHealthAiSummary produces crisp bilingual prompts & module stays within <= 320L", () => {
  const topo = mkTopo(
    { a: mkNode("a", "builtin:engineer") },
    { e1: { id: "e1", from: "a", to: "a", kind: "required", enabled: true } },
  );
  const rep = inspectGraphHealth({ topology: topo, prefabs: PREFABS });
  const zh = buildGraphHealthAiSummary(rep, "视频产线", true);
  const en = buildGraphHealthAiSummary(rep, "Video Pipeline", false);
  assert.match(zh, /视频产线.*80\/100.*E01_self_loop/s);
  assert.match(en, /Video Pipeline.*80\/100.*E01_self_loop/s);

  const modPath = path.resolve(import.meta.dirname, "../lib/graph-health-inspector.ts");
  const lines = readFileSync(modPath, "utf8").split(/\r?\n/).length;
  assert.ok(lines <= 320, `graph-health-inspector.ts is ${lines}L (cap 320L)`);
});
