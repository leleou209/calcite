/** 图域单元测试：诊断 + 编译。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { compileGraph, diagnoseGraph } from "@calcite/graph";
import { CompileError, type GraphDef } from "@calcite/contract";

function chain(overrides: Partial<GraphDef> = {}): GraphDef {
  return {
    id: "g",
    nodes: {
      a: { id: "a", kind: "white", persona: "", white: { defaultContent: "x" } },
      b: { id: "b", kind: "engineer", persona: "" },
      c: { id: "c", kind: "black", persona: "", black: { outputPath: "o" } },
    },
    edges: {
      e1: { id: "e1", from: "a", to: "b", required: true },
      e2: { id: "e2", from: "b", to: "c", required: true },
    },
    ...overrides,
  };
}

test("编译：拓扑阶段与 Barrier 索引", () => {
  const plan = compileGraph(chain());
  assert.deepEqual(plan.stages, [["a"], ["b"], ["c"]]);
  const b = plan.nodes.find((n) => n.id === "b")!;
  assert.deepEqual(b.requiredIncoming, ["e1"]);
  assert.deepEqual(b.optionalIncoming, []);
});

test("可选边不入 Barrier", () => {
  const g = chain({
    edges: {
      e1: { id: "e1", from: "a", to: "b", required: true },
      e2: { id: "e2", from: "b", to: "c", required: true },
      e3: { id: "e3", from: "a", to: "b", required: false },
    },
  });
  const plan = compileGraph(g);
  const b = plan.nodes.find((n) => n.id === "b")!;
  assert.deepEqual(b.requiredIncoming, ["e1"]);
  assert.deepEqual(b.optionalIncoming, ["e3"]);
});

test("reject 边永不作为 Barrier", () => {
  const g: GraphDef = {
    id: "g",
    nodes: {
      a: { id: "a", kind: "white", persona: "", white: { defaultContent: "x" } },
      w: { id: "w", kind: "engineer", persona: "" },
      i: { id: "i", kind: "inspector", persona: "" },
    },
    edges: {
      e1: { id: "e1", from: "a", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject" },
    },
  };
  const plan = compileGraph(g);
  const w = plan.nodes.find((n) => n.id === "w")!;
  assert.deepEqual(w.requiredIncoming, ["e1"], "reject 边不得计入 Barrier");
  assert.deepEqual(w.optionalIncoming, ["e3"]);
});

test("required 边成环 → 编译错误", () => {
  const g = chain({
    edges: {
      e1: { id: "e1", from: "a", to: "b", required: true },
      e2: { id: "e2", from: "b", to: "c", required: true },
      e3: { id: "e3", from: "c", to: "a", required: true },
    },
  });
  assert.throws(() => compileGraph(g), CompileError);
});

test("maxLoopCount 非非负整数 → 编译错误", () => {
  assert.throws(() => compileGraph(chain({ maxLoopCount: -1 })), CompileError);
  assert.throws(() => compileGraph(chain({ maxLoopCount: 1.5 })), CompileError);
  assert.equal(compileGraph(chain({ maxLoopCount: "3" as unknown as number })).maxLoopCount, 3);
});

test("诊断：未知节点 / 孤立节点 / 死端", () => {
  const g = chain({
    nodes: {
      ...chain().nodes,
      ghost: { id: "ghost", kind: "agent", persona: "" },
    },
    edges: {
      e1: { id: "e1", from: "a", to: "b", required: true },
      e2: { id: "e2", from: "b", to: "c", required: true },
      bad: { id: "bad", from: "a", to: "nope", required: true },
    },
  });
  const codes = diagnoseGraph(g).map((d) => d.code);
  assert.ok(codes.includes("unknown_node"));
  assert.ok(codes.includes("isolated_node"));
});

test("诊断：reader 声明写类工具 → error", () => {
  const g = chain({
    nodes: {
      r: { id: "r", kind: "reader", persona: "", tools: ["read", "write"] },
      c: { id: "c", kind: "black", persona: "", black: { outputPath: "o" } },
    },
    edges: { e1: { id: "e1", from: "r", to: "c", required: true } },
  });
  const diags = diagnoseGraph(g);
  assert.ok(diags.some((d) => d.code === "reader_not_readonly" && d.severity === "error"));
});

test("阶段：reject 边不参与 Barrier 递减（否则拓扑层错乱）", () => {
  const g: GraphDef = {
    id: "g",
    nodes: {
      a: { id: "a", kind: "white", persona: "", white: { defaultContent: "x" } },
      w: { id: "w", kind: "engineer", persona: "" },
      i: { id: "i", kind: "inspector", persona: "" },
      z: { id: "z", kind: "engineer", persona: "" },
      b: { id: "b", kind: "black", persona: "", black: { outputPath: "o" } },
    },
    edges: {
      e1: { id: "e1", from: "a", to: "w", required: true },
      e2: { id: "e2", from: "w", to: "i", required: true },
      e3: { id: "e3", from: "i", to: "w", required: true, annotation: "reject" },
      e4: { id: "e4", from: "i", to: "z", required: true },
      e5: { id: "e5", from: "z", to: "b", required: true },
    },
  };
  const plan = compileGraph(g);
  assert.deepEqual(plan.stages, [["a"], ["w"], ["i"], ["z"], ["b"]]);
});

test("诊断：禁用的边不参与（未知节点/自环不误报）", () => {
  const g = chain({
    edges: {
      e1: { id: "e1", from: "a", to: "b", required: true },
      e2: { id: "e2", from: "b", to: "c", required: true },
      dead: { id: "dead", from: "ghost", to: "b", required: true, enabled: false },
    },
  });
  assert.equal(diagnoseGraph(g).filter((d) => d.severity === "error").length, 0);
  assert.doesNotThrow(() => compileGraph(g));
});

test("诊断：reject 边起点非 inspector → error", () => {
  const g: GraphDef = {
    id: "g",
    nodes: {
      a: { id: "a", kind: "white", persona: "", white: { defaultContent: "x" } },
      b: { id: "b", kind: "engineer", persona: "" },
    },
    edges: { e1: { id: "e1", from: "a", to: "b", required: true, annotation: "reject" } },
  };
  assert.ok(diagnoseGraph(g).some((d) => d.code === "reject_from_non_inspector"));
});

test("编译：种类配置（planner/reader/assistant/fanout）不丢失", () => {
  const g: GraphDef = {
    id: "cfg",
    nodes: {
      p: {
        id: "p",
        kind: "planner",
        persona: "",
        planner: { tool: "submit_plan" },
        assistant: { tool: "submit_spec" },
        fanout: { worker: { kind: "engineer", persona: "w" }, join: "json" },
      },
      r: { id: "r", kind: "reader", persona: "", reader: { tools: ["read"] } },
      c: { id: "c", kind: "black", persona: "", black: { outputPath: "o" } },
    },
    edges: {
      e1: { id: "e1", from: "p", to: "r", required: true },
      e2: { id: "e2", from: "r", to: "c", required: true },
    },
  };
  const plan = compileGraph(g);
  const p = plan.nodes.find((n) => n.id === "p")!;
  assert.deepEqual(p.planner, { tool: "submit_plan" });
  assert.deepEqual(p.assistant, { tool: "submit_spec" });
  assert.deepEqual(p.fanout, { worker: { kind: "engineer", persona: "w" }, join: "json" });
  assert.deepEqual(plan.nodes.find((n) => n.id === "r")!.reader, { tools: ["read"] });
});

test("七种节点种类均可编译", () => {
  const kinds = ["white", "agent", "engineer", "inspector", "black", "planner", "reader"] as const;
  const nodes: GraphDef["nodes"] = {};
  const edges: GraphDef["edges"] = {};
  kinds.forEach((k, i) => {
    nodes[`n${i}`] = { id: `n${i}`, kind: k, persona: "" };
    if (i > 0) edges[`e${i}`] = { id: `e${i}`, from: `n${i - 1}`, to: `n${i}`, required: true };
  });
  const plan = compileGraph({ id: "all", nodes, edges });
  assert.equal(plan.nodes.length, 7);
});
