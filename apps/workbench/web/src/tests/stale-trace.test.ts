import { test } from "node:test";
import assert from "node:assert/strict";
import type {
  EdgeDef,
  NodeInstance,
  Primitive,
  SlotMeta,
  StaleReason,
  StaleState,
  StaleStatus,
  Topology,
} from "../types.ts";
import {
  STALE_REASON_LABELS,
  buildImpactPreviewOverlay,
  traceStaleChain,
} from "../lib/stale-trace.ts";

function node(uid: string, primitive: Primitive = "worker", extra: Partial<NodeInstance> = {}): NodeInstance {
  return { uid, primitive, overrides: {}, lifecycle: "active", execMode: "active", ...extra };
}

function edge(id: string, from: string, to: string, kind: EdgeDef["kind"] = "required"): EdgeDef {
  return { id, from, to, kind, enabled: true };
}

function topology(nodes: NodeInstance[], edges: EdgeDef[]): Topology {
  return {
    schemaVersion: 2,
    id: "g",
    name: "G",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: Object.fromEntries(edges.map((e) => [e.id, e])),
  };
}

function state(uid: string, status: StaleStatus = "stale", reasons: StaleReason[] = []): StaleState {
  return { nodeUid: uid, status, reasons };
}

function pin(uid: string): SlotMeta {
  return { nodeUid: uid, entryCount: 1, latestEntry: 1, pin: { pinned: true, pinnedAt: 1 } };
}

test("7 类 StaleReasonCode 均有 UI 短标签", () => {
  assert.equal(Object.keys(STALE_REASON_LABELS).length, 7);
  assert.equal(STALE_REASON_LABELS.node_config_changed, "配置变更");
  assert.equal(STALE_REASON_LABELS.upstream_output_changed, "上游产出变化");
});

test("本节点根因：config / prefab / blackboard / never_executed 精准归因", () => {
  const graph = topology(
    [node("cfg"), node("pf"), node("bb"), node("empty"), node("focus")],
    [],
  );
  const common = { focus: { nodeUid: "focus", status: "fresh" as const, reasons: [] } };

  const cfg = traceStaleChain("cfg", graph, { ...common, cfg: state("cfg", "stale", [{ code: "node_config_changed", detail: "persona changed" }]) }, {});
  assert.equal(cfg.nodeRoles.cfg, "focus");
  assert.ok(cfg.rootCauseSummaries[0]!.codes.includes("node_config_changed"));

  const pf = traceStaleChain("pf", graph, { ...common, pf: state("pf", "stale", [{ code: "prefab_updated", sourceId: "builtin:engineer", detail: "v1→v2" }]) }, {});
  assert.deepEqual(pf.rootCauseSummaries[0]!.prefabIds, ["builtin:engineer"]);

  const bb = traceStaleChain("bb", graph, { ...common, bb: state("bb", "stale", [{ code: "blackboard_changed", sourceId: "spec", detail: "spec v2" }]) }, {});
  assert.deepEqual(bb.rootCauseSummaries[0]!.blackboardKeys, ["spec"]);

  const empty = traceStaleChain("empty", graph, { ...common, empty: state("empty", "empty", [{ code: "never_executed", detail: "无留档" }]) }, {});
  assert.ok(empty.rootCauseSummaries[0]!.codes.includes("never_executed"));
});

test("upstream_output_changed：fresh 上游即根因并终止逆溯", () => {
  const graph = topology([node("p"), node("u")], [edge("e1", "p", "u")]);
  const staleness = {
    p: state("p", "fresh"),
    u: state("u", "stale", [{ code: "upstream_output_changed", sourceId: "p", detail: "产出变了" }]),
  };
  const trace = traceStaleChain("u", graph, staleness, {});
  assert.equal(trace.nodeRoles.p, "root_cause");
  assert.ok(trace.highlightedEdgeIds.has("e1"));
  assert.equal(trace.rootCauseSummaries[0]!.uid, "p");
});

test("upstream_output_changed：Pinned 上游即根因（Pin 源截断）", () => {
  const graph = topology([node("p"), node("u")], [edge("e1", "p", "u")]);
  const staleness = {
    p: state("p", "pinned"),
    u: state("u", "stale", [{ code: "upstream_output_changed", sourceId: "p", detail: "Pin 载荷变了" }]),
  };
  const trace = traceStaleChain("u", graph, staleness, { p: pin("p") });
  assert.equal(trace.nodeRoles.p, "root_cause");
  assert.equal(trace.rootCauseSummaries[0]!.uid, "p");
});

test("upstream_stale 纯传播链：中间节点 upstream_chain，终点根因", () => {
  const graph = topology(
    [node("q"), node("p"), node("u")],
    [edge("e1", "q", "p"), edge("e2", "p", "u")],
  );
  const staleness = {
    q: state("q", "stale", [{ code: "node_config_changed", detail: "q 配置变更" }]),
    p: state("p", "stale", [{ code: "upstream_stale", sourceId: "q", detail: "上游 q 脏" }]),
    u: state("u", "stale", [{ code: "upstream_stale", sourceId: "p", detail: "上游 p 脏" }]),
  };
  const trace = traceStaleChain("u", graph, staleness, {});
  assert.equal(trace.nodeRoles.p, "upstream_chain");
  assert.equal(trace.nodeRoles.q, "root_cause");
  assert.ok(trace.highlightedEdgeIds.has("e1"));
  assert.ok(trace.highlightedEdgeIds.has("e2"));
});

test("upstream_cleared：继续上溯到 never_executed 根因", () => {
  const graph = topology([node("p"), node("u")], [edge("e1", "p", "u")]);
  const staleness = {
    p: state("p", "empty", [{ code: "never_executed", detail: "已清空" }]),
    u: state("u", "stale", [{ code: "upstream_cleared", sourceId: "p", detail: "上游已清空" }]),
  };
  const trace = traceStaleChain("u", graph, staleness, {});
  assert.equal(trace.nodeRoles.p, "root_cause");
  assert.ok(trace.rootCauseSummaries[0]!.codes.includes("never_executed"));
});

test("下游波及：普通节点 downstream_affected，mute 截断，Pin 截断", () => {
  const graph = topology(
    [node("a", "source"), node("b"), node("c"), node("m", "worker", { execMode: "mute" }), node("d")],
    [edge("e1", "a", "b"), edge("e2", "b", "c"), edge("e3", "a", "m"), edge("e4", "m", "d")],
  );
  const staleness = { a: state("a", "stale") };
  const normal = traceStaleChain("a", graph, staleness, {});
  assert.equal(normal.nodeRoles.b, "downstream_affected");
  assert.equal(normal.nodeRoles.c, "downstream_affected");
  assert.equal(normal.nodeRoles.m, "muted_boundary");
  assert.equal(normal.nodeRoles.d, undefined, "mute 必须截断，不继续波及 d");

  const pinned = traceStaleChain("a", graph, staleness, { b: pin("b") });
  assert.equal(pinned.nodeRoles.b, "pin_boundary");
  assert.equal(pinned.nodeRoles.c, undefined, "Pin 必须截断，不继续波及 c");
  assert.ok(pinned.highlightedEdgeIds.has("e1"));
});

test("菱形 DAG：一路 Pin 一路未 Pin，下游仍必须标记受影响", () => {
  const graph = topology(
    [node("a", "source"), node("b"), node("c"), node("d")],
    [edge("ab", "a", "b"), edge("ac", "a", "c"), edge("bd", "b", "d"), edge("cd", "c", "d")],
  );
  const trace = traceStaleChain("a", graph, { a: state("a", "stale") }, { b: pin("b") });
  assert.equal(trace.nodeRoles.b, "pin_boundary");
  assert.equal(trace.nodeRoles.c, "downstream_affected");
  assert.equal(trace.nodeRoles.d, "downstream_affected", "C 路径仍可到达 D，绝不能被 B 的 Pin 误截断");
  assert.ok(trace.highlightedEdgeIds.has("cd"));
  assert.ok(trace.highlightedEdgeIds.has("ab"), "Pin 边界自身的入边应高亮");
});

test("buildImpactPreviewOverlay：rerun/reuse/pin_guard/muted 四色与边高亮", () => {
  const graph = topology(
    [node("a", "source"), node("b"), node("c"), node("d"), node("e")],
    [edge("ca", "c", "a"), edge("da", "d", "a"), edge("ab", "a", "b"), edge("eb", "e", "b")],
  );
  const staleness = { d: state("d", "pinned") };
  const overlay = buildImpactPreviewOverlay(
    "a",
    "replay_from_node",
    {
      nodesToExecute: ["a", "b"],
      nodesReusedFromSlot: ["c", "d"],
      nodesPruned: ["e"],
      savedUsdEstimate: 0.14,
    },
    graph,
    staleness,
    { d: pin("d") },
  );
  assert.deepEqual(overlay.nodeRoles, {
    a: "rerun",
    b: "rerun",
    c: "reuse",
    d: "pin_guard",
    e: "muted",
  });
  assert.equal(overlay.rerunCount, 2);
  assert.equal(overlay.reuseCount, 1);
  assert.equal(overlay.pinGuardCount, 1);
  assert.equal(overlay.savedUsdEstimate, 0.14);
  assert.ok(overlay.highlightedEdgeIds.has("ca"));
  assert.ok(overlay.highlightedEdgeIds.has("da"));
  assert.ok(overlay.highlightedEdgeIds.has("ab"));
  assert.ok(!overlay.highlightedEdgeIds.has("eb"), "muted 上游入边不得高亮");
});
