import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import type { EdgeDef, LayoutEntry, NodeInstance, Primitive, Topology } from "../types.ts";
import {
  computeAlignedPositions,
  computeLayeredLayout,
  findNodesInMarquee,
} from "../lib/auto-layout.ts";

function node(uid: string, primitive: Primitive, extra: Partial<NodeInstance> = {}): NodeInstance {
  return { uid, primitive, overrides: {}, lifecycle: "active", execMode: "active", ...extra };
}

function edge(id: string, from: string, to: string, kind: EdgeDef["kind"] = "required", enabled = true): EdgeDef {
  return { id, from, to, kind, enabled };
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

function chain(): Topology {
  return topology(
    [node("s", "source"), node("a", "worker"), node("b", "worker"), node("k", "sink")],
    [edge("e1", "s", "a"), edge("e2", "a", "b"), edge("e3", "b", "k")],
  );
}

test("AutoLayout：链式图按层排列且 sink 置右", () => {
  const result = computeLayeredLayout(chain(), {});
  assert.equal(result.layerCount, 4);
  const p = result.positions;
  assert.ok(p.s!.x < p.a!.x && p.a!.x < p.b!.x && p.b!.x < p.k!.x);
  assert.equal(p.s!.y, p.k!.y, "单节点列应垂直居中");
  assert.equal(p.s!.w, 268);
  assert.equal(p.s!.h, 152);
});

test("AutoLayout：reject/error 反馈边进入 feedbackEdges，不扰乱层级", () => {
  const graph = topology(
    [node("s", "source"), node("a", "worker"), node("b", "worker"), node("j", "judge")],
    [
      edge("e1", "s", "a"),
      edge("e2", "a", "b"),
      edge("e3", "b", "j"),
      edge("r", "j", "a", "reject"),
      edge("x", "b", "s", "error"),
    ],
  );
  const result = computeLayeredLayout(graph, {});
  assert.deepEqual(result.feedbackEdges.sort(), ["r", "x"]);
  assert.equal(result.layerCount, 4);
  assert.ok(result.positions.j!.x > result.positions.b!.x, "反馈边不得把 judge 拉回左侧");
  assert.equal(result.reversedForwardEdges.length, 0);
});

test("AutoLayout：前向环三色 DFS 破环且确定性", () => {
  const graph = topology(
    [node("a", "worker"), node("b", "worker")],
    [edge("e_ab", "a", "b", "required"), edge("e_ba", "b", "a", "conditional", false)],
  );
  const enabled = topology(
    [node("a", "worker"), node("b", "worker")],
    [edge("e_ab", "a", "b"), edge("e_ba", "b", "a", "conditional")],
  );
  const cycle = computeLayeredLayout(enabled, {});
  assert.equal(cycle.reversedForwardEdges.length, 1);
  assert.equal(cycle.layerCount, 2);
  assert.ok(cycle.positions.b!.x > cycle.positions.a!.x);
  const again = computeLayeredLayout(enabled, {});
  assert.deepEqual(again, cycle, "重复调用必须 100% 确定性");
  assert.equal(computeLayeredLayout(graph, {}).layerCount, 2);
});

test("AutoLayout：孤立节点排在主图下方，不挤占第 0 列", () => {
  const graph = topology(
    [node("s", "source"), node("a", "worker"), node("lone", "worker"), node("lone2", "worker")],
    [edge("e1", "s", "a")],
  );
  const result = computeLayeredLayout(graph, {});
  const mainBottom = Math.max(result.positions.s!.y + result.positions.s!.h, result.positions.a!.y + result.positions.a!.h);
  assert.ok(result.positions.lone!.y > mainBottom);
  assert.equal(result.positions.lone!.y, result.positions.lone2!.y);
  assert.ok(result.positions.lone!.x < result.positions.lone2!.x);
});

test("AutoLayout：子集局部重排锚定子集包围盒左上角，外围坐标保留", () => {
  const graph = topology(
    [node("s", "source"), node("a", "worker"), node("b", "worker"), node("c", "worker")],
    [edge("e1", "s", "a"), edge("e2", "a", "b"), edge("e3", "b", "c")],
  );
  const current: Record<string, LayoutEntry> = {
    s: { x: 10, y: 20, w: 184, h: 92 },
    a: { x: 300, y: 400, w: 184, h: 92 },
    b: { x: 600, y: 460, w: 184, h: 92 },
    c: { x: 900, y: 520, w: 184, h: 92 },
  };
  const result = computeLayeredLayout(graph, current, { subsetUids: ["b", "c"] });
  assert.deepEqual(result.positions.s, current.s, "未选中的 s 坐标不得改变");
  assert.deepEqual(result.positions.a, current.a, "未选中的 a 坐标不得改变");
  assert.equal(result.positions.b!.x, 600);
  assert.equal(result.positions.b!.y, 464, "锚定起点经过 8px 网格对齐");
  assert.ok(result.positions.c!.x > result.positions.b!.x);
});

test("findNodesInMarquee：AABB 相交、archived 与缺失坐标安全跳过", () => {
  const nodes = {
    a: node("a", "worker"),
    b: node("b", "worker"),
    old: node("old", "worker", { lifecycle: "archived" }),
    ghost: node("ghost", "worker"),
  };
  const layout = {
    a: { x: 0, y: 0, w: 184, h: 92 },
    b: { x: 500, y: 500, w: 184, h: 92 },
    old: { x: 0, y: 0, w: 184, h: 92 },
  };
  assert.deepEqual(findNodesInMarquee({ startX: -10, startY: -10, curX: 100, curY: 50 }, nodes, layout), ["a"]);
  assert.deepEqual(findNodesInMarquee({ startX: 0, startY: 0, curX: 800, curY: 800 }, nodes, layout), ["a", "b"]);
  assert.deepEqual(findNodesInMarquee({ startX: 1000, startY: 1000, curX: 1100, curY: 1100 }, nodes, layout), []);
});

test("computeAlignedPositions：left / center_y 公式", () => {
  const layout = {
    a: { x: 20, y: 10, w: 184, h: 92 },
    b: { x: 300, y: 210, w: 184, h: 92 },
    c: { x: 500, y: 410, w: 184, h: 92 },
  };
  assert.deepEqual(computeAlignedPositions(["a", "b", "c"], layout, "left"), {
    a: { x: 24, y: 10 },
    b: { x: 24, y: 210 },
    c: { x: 24, y: 410 },
  });
  const centered = computeAlignedPositions(["a", "b", "c"], layout, "center_y");
  assert.equal(centered.a!.y, centered.b!.y);
  assert.equal(centered.b!.y, centered.c!.y);
  assert.equal(centered.a!.y % 8, 0);
});

test("computeAlignedPositions：distribute_x / distribute_y 与 <3 边界", () => {
  const layout = {
    a: { x: 0, y: 0, w: 184, h: 92 },
    b: { x: 100, y: 100, w: 184, h: 92 },
    c: { x: 400, y: 400, w: 184, h: 92 },
  };
  const dx = computeAlignedPositions(["a", "b", "c"], layout, "distribute_x");
  assert.deepEqual(dx.a, { x: 0, y: 0 });
  assert.deepEqual(dx.c, { x: 400, y: 400 });
  assert.equal(dx.b!.x, 200);
  const dy = computeAlignedPositions(["a", "b", "c"], layout, "distribute_y");
  assert.equal(dy.b!.y, 200);
  assert.deepEqual(computeAlignedPositions(["a", "b"], layout, "distribute_x"), {});
  assert.deepEqual(computeAlignedPositions(["a"], layout, "left"), {});
});

test("性能：100 节点 / 158 边分层布局 < 15ms（中位数 + 负载倍率护栏）", () => {
  const nodes: NodeInstance[] = [node("n0", "source")];
  for (let i = 1; i < 100; i++) nodes.push(node(`n${i}`, i === 99 ? "sink" : "worker"));
  const edges: EdgeDef[] = [];
  for (let i = 0; i < 99; i++) edges.push(edge(`e${i}`, `n${i}`, `n${i + 1}`));
  for (let i = 0; i < 59; i++) edges.push(edge(`skip${i}`, `n${i}`, `n${i + 2}`, "optional"));
  const graph = topology(nodes, edges);
  // 预热 JIT，消除并行单测冷启动毛刺
  computeLayeredLayout(graph, {});
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    computeLayeredLayout(graph, {});
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const median = samples[1]!;
  const rawMult = Number(process.env.PERF_BUDGET_MULTIPLIER ?? (process.env.CI ? "4" : "3"));
  const multiplier = Number.isFinite(rawMult) && rawMult > 0 ? rawMult : 3;
  const budgetMs = 15 * multiplier;
  assert.ok(
    median < budgetMs,
    `100 节点布局中位数耗时 ${median.toFixed(2)}ms 超过 ${budgetMs.toFixed(1)}ms（samples=${samples.map((s) => s.toFixed(2)).join(",")}, mult=${multiplier}）`,
  );
});
