import { test } from "node:test";
import assert from "node:assert/strict";
import { applyOpsToTopology, computeFit, normalizeRunSummary, normalizeSlotMeta } from "../lib/graph-ops.ts";
import type { Prefab, Topology } from "../types.ts";

function topo(): Topology {
  return {
    schemaVersion: 2,
    id: "g",
    name: "G",
    profileTags: [],
    version: 3,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {
      a: { uid: "a", primitive: "worker", overrides: { label: "A" }, lifecycle: "active", execMode: "active" },
      b: { uid: "b", primitive: "worker", overrides: { label: "B" }, lifecycle: "active", execMode: "active" },
    },
    edges: { e1: { id: "e1", from: "a", to: "b", kind: "required", enabled: true } },
  };
}

const prefab: Prefab = {
  id: "builtin:test",
  name: "测试件",
  description: "",
  category: "agent",
  icon: "worker",
  primitive: "worker",
  version: 1,
  defaults: { label: "测试件默认名", persona: "P" },
  builtin: true,
};

test("computeFit：真实包围盒居中适配，空集合安全", () => {
  const vp = computeFit([
    { x: 100, y: 100, w: 100, h: 50 },
    { x: 500, y: 300, w: 100, h: 50 },
  ], { width: 800, height: 600 }, 50);
  assert.ok(vp.scale > 0 && vp.scale <= 1);
  // 包围盒中心应映射到画布中心
  const centerX = (100 + 600) / 2;
  const centerY = (100 + 350) / 2;
  assert.ok(Math.abs(vp.tx + centerX * vp.scale - 400) < 0.001);
  assert.ok(Math.abs(vp.ty + centerY * vp.scale - 300) < 0.001);
  assert.deepEqual(computeFit([], { width: 800, height: 600 }), { scale: 1, tx: 0, ty: 0 });
});

test("normalizeSlotMeta：空槽 / 旧 SlotEntryRecord / 新 SlotMeta 都不抛 TypeError", () => {
  assert.deepEqual(normalizeSlotMeta(undefined, "n1"), { nodeUid: "n1", entryCount: 0 });
  assert.deepEqual(normalizeSlotMeta(null, "n1"), { nodeUid: "n1", entryCount: 0 });
  const legacy = normalizeSlotMeta({ nodeUid: "n1", entry: 3, status: "completed", output: { content: "x" } }, "n1");
  assert.equal(legacy.latestEntry, 3);
  assert.equal(legacy.entryCount, 1);
  assert.ok(legacy.latestRecord);
  const modern = normalizeSlotMeta({ nodeUid: "n1", latestEntry: 5, entryCount: 5, pin: { pinned: true, pinnedAt: 1 } }, "n1");
  assert.equal(modern.latestEntry, 5);
  assert.equal(modern.entryCount, 5);
  assert.equal(modern.pin?.pinned, true);
});

test("normalizeRunSummary：后端 run.list 缺 goal/costUsd 也不崩", () => {
  const summary = normalizeRunSummary({ runId: "r1", graphId: "g", branchId: "main", status: "completed", createdAt: 10, endedAt: 20 });
  assert.equal(summary.runId, "r1");
  assert.equal(summary.goal, "");
  assert.equal(summary.costUsd, undefined);
  assert.equal(summary.updatedAt, 20);
});

test("applyOpsToTopology：删边 / 归档 / 恢复 / 新建预制件实例预演", () => {
  const deleted = applyOpsToTopology(topo(), [{ op: "delete_edge", id: "e1" }], [prefab]);
  assert.equal(deleted.edges.e1, undefined);
  assert.equal(topo().edges.e1?.id, "e1", "预演不得改原拓扑");

  const archived = applyOpsToTopology(topo(), [{ op: "archive_node", uid: "b" }], [prefab]);
  assert.equal(archived.nodes.b?.lifecycle, "archived");
  assert.equal(archived.edges.e1?.enabled, false);
  const restored = applyOpsToTopology(archived, [{ op: "restore_node", uid: "b" }], [prefab]);
  assert.equal(restored.nodes.b?.lifecycle, "active");

  const added = applyOpsToTopology(topo(), [{ op: "instantiate_prefab", uid: "c", prefabId: "builtin:test" }], [prefab]);
  assert.equal(added.nodes.c?.overrides.label, "测试件默认名");
  assert.equal(added.nodes.c?.prefabId, "builtin:test");

  const patched = applyOpsToTopology(topo(), [{ op: "patch_node_overrides", uid: "a", patch: { label: "A2" }, unsetFields: [] }], [prefab]);
  assert.equal(patched.nodes.a?.overrides.label, "A2");
});
