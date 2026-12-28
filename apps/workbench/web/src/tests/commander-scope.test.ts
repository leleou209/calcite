import { test } from "node:test";
import assert from "node:assert/strict";
import type { EdgeDef, Layout, NodeConfig, NodeInstance, Topology } from "../types.ts";
import { buildFlowGraph } from "../lib/flow-graph.ts";

function commander(uid: string, id: string, level: number, parent?: string): NodeInstance {
  const authority: NodeConfig["authority"] = {
    role: "commander",
    commanderId: id,
    level,
    color: level === 1 ? "#7C3AED" : "#0EA5E9",
    supervision: "scope",
    skills: [],
  };
  if (parent) authority.parentCommanderId = parent;
  return {
    uid,
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: { label: id, authority },
  };
}

function worker(uid: string): NodeInstance {
  return {
    uid,
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: { label: uid },
  };
}

function topology(nodes: NodeInstance[], edges: EdgeDef[]): Topology {
  return {
    schemaVersion: 2,
    id: "g_scope",
    name: "scope",
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: Object.fromEntries(edges.map((edge) => [edge.id, edge])),
  };
}

function edge(id: string, from: string, to: string): EdgeDef {
  return { id, from, to, fromPort: "required", toPort: "in", kind: "required", enabled: true };
}

const LAYOUT: Layout = {
  schemaVersion: 1,
  graphId: "g_scope",
  nodes: {
    c1: { x: 100, y: 100, w: 140, h: 140, shape: "circle" },
    c2: { x: 380, y: 220, w: 140, h: 140, shape: "circle" },
    w1: { x: 660, y: 180, w: 280, h: 192 },
  },
  groups: {},
  viewport: { tx: 0, ty: 0, scale: 1 },
};

test("指挥官辖区覆盖自身与全部后代，并对子辖区局部覆盖", () => {
  const topo = topology(
    [commander("c1", "C-01", 1), commander("c2", "C-01-01", 2, "C-01"), worker("w1")],
    [edge("e1", "c1", "c2"), edge("e2", "c2", "w1")],
  );
  const built = buildFlowGraph({ topology: topo, layout: LAYOUT.nodes });
  assert.equal(built.scopes?.length, 2);
  const parent = built.scopes!.find((scope) => scope.commanderUid === "c1")!;
  const child = built.scopes!.find((scope) => scope.commanderUid === "c2")!;
  assert.equal(parent.commanderId, "C-01");
  assert.equal(child.commanderId, "C-01-01");
  assert.equal(parent.level, 1);
  assert.equal(child.level, 2);
  assert.deepEqual(new Set(parent.memberUids), new Set(["c1", "c2", "w1"]));
  assert.deepEqual(new Set(child.memberUids), new Set(["c2", "w1"]));
  assert.equal(built.edges.every((edge) => edge.type === "management"), true, "管理位关系必须走直线双向边");
  assert.equal(
    built.edges.find((edge) => edge.source === "c1" && edge.target === "c2")?.data.relationLabel,
    "管辖",
  );
  assert.equal(
    built.edges.find((edge) => edge.source === "c2" && edge.target === "w1")?.data.relationLabel,
    "任务",
  );
  assert.ok(built.edges.every((edge) => edge.sourceHandle?.startsWith("mgmt_") || edge.targetHandle.startsWith("mgmt_")));
  const c1Anchors = built.nodes.find((node) => node.id === "c1")?.data.managementAnchors ?? [];
  assert.equal(c1Anchors.length, 1, "每条已有关系只生成一个表面接触点");
  assert.equal(c1Anchors[0]?.kind, "out");
  assert.equal(typeof c1Anchors[0]?.angle, "number");
  assert.ok(parent.points && parent.points.length >= 4, "辖区必须输出不规则包络点");
  assert.ok(parent.width > child.width, "父辖区必须包住子辖区");
  assert.ok(parent.height > child.height, "父辖区必须包住子辖区");
  assert.ok(child.x >= parent.x && child.y >= parent.y);
  assert.ok(child.x + child.width <= parent.x + parent.width);
  assert.ok(child.y + child.height <= parent.y + parent.height);
});

test("同级辖区只包含自己的下系，不串到兄弟辖区", () => {
  const topo = topology(
    [commander("c1", "C-01", 1), commander("c2", "C-02", 1), worker("w1"), worker("w2")],
    [edge("e1", "c1", "w1"), edge("e2", "c2", "w2")],
  );
  const built = buildFlowGraph({ topology: topo, layout: LAYOUT.nodes });
  const scopes = built.scopes ?? [];
  assert.equal(scopes.length, 2);
  const c1 = scopes.find((scope) => scope.commanderUid === "c1")!;
  const c2 = scopes.find((scope) => scope.commanderUid === "c2")!;
  assert.deepEqual(new Set(c1.memberUids), new Set(["c1", "w1"]));
  assert.deepEqual(new Set(c2.memberUids), new Set(["c2", "w2"]));
  assert.ok(!c1.memberUids.includes("w2"), "C-01 辖区不得包含兄弟辖区的 w2");
  assert.ok(!c2.memberUids.includes("w1"), "C-02 辖区不得包含兄弟辖区的 w1");
});

test("单独指挥官也保留自身辖区的浅色底", () => {
  const built = buildFlowGraph({
    topology: topology([commander("c1", "C-01", 1)], []),
    layout: LAYOUT.nodes,
  });
  assert.equal(built.scopes?.length, 1);
  assert.deepEqual(built.scopes?.[0]?.memberUids, ["c1"]);
});

test("没有指挥官时不生成辖区层", () => {
  const built = buildFlowGraph({ topology: topology([worker("w1")], []), layout: LAYOUT.nodes });
  assert.equal(built.scopes, undefined);
});

test("ownerCommanderId 优先于数据边：跨辖区数据边不染色兄弟 worker", () => {
  const ownedWorker = (uid: string, owner: string): NodeInstance => ({
    uid,
    primitive: "worker",
    lifecycle: "active",
    execMode: "active",
    overrides: {
      label: uid,
      authority: { role: "worker", ownerCommanderId: owner },
    },
  });
  const topo = topology(
    [commander("c1", "C-01", 1), commander("c2", "C-02", 1), ownedWorker("w1", "C-01"), ownedWorker("w2", "C-02")],
    [edge("e1", "c1", "w1"), edge("e2", "c2", "w2"), edge("data_cross", "c1", "w2")],
  );
  const built = buildFlowGraph({ topology: topo, layout: LAYOUT.nodes });
  const c1 = built.scopes?.find((scope) => scope.commanderUid === "c1")!;
  const c2 = built.scopes?.find((scope) => scope.commanderUid === "c2")!;
  assert.deepEqual(new Set(c1.memberUids), new Set(["c1", "w1"]));
  assert.deepEqual(new Set(c2.memberUids), new Set(["c2", "w2"]));
});

test("协作边不推断父子辖区；反向边不会把上级吞进下级", () => {
  const collaboration: EdgeDef = {
    id: "collab",
    from: "c1",
    to: "c2",
    fromPort: "required",
    toPort: "in",
    kind: "required",
    enabled: true,
    label: "协作",
  };
  const built = buildFlowGraph({
    topology: topology([commander("c1", "C-01", 1), commander("c2", "C-02", 1)], [collaboration]),
    layout: LAYOUT.nodes,
  });
  const c1 = built.scopes?.find((scope) => scope.commanderUid === "c1")!;
  const c2 = built.scopes?.find((scope) => scope.commanderUid === "c2")!;
  assert.deepEqual(new Set(c1.memberUids), new Set(["c1"]));
  assert.deepEqual(new Set(c2.memberUids), new Set(["c2"]));

  const reverse = buildFlowGraph({
    topology: topology(
      [commander("c1", "C-01", 1), commander("c2", "C-01-01", 2, "C-01"), worker("w1")],
      [edge("reverse", "c2", "c1"), edge("task", "c2", "w1")],
    ),
    layout: LAYOUT.nodes,
  });
  const parent = reverse.scopes?.find((scope) => scope.commanderUid === "c1")!;
  const child = reverse.scopes?.find((scope) => scope.commanderUid === "c2")!;
  assert.deepEqual(new Set(parent.memberUids), new Set(["c1", "c2", "w1"]));
  assert.deepEqual(new Set(child.memberUids), new Set(["c2", "w1"]));
});