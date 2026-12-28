/** W2-2：GraphEditor.restoreVersion 追加式版本恢复单元测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { ResourceNotFoundError, type GraphOp } from "@calcite/contract";

function env(): { ws: string; store: GraphPackageStore; editor: GraphEditor; cleanup: () => void } {
  const ws = mkdtempSync(join(tmpdir(), "calcite-restore-"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  return { ws, store, editor, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

async function buildThreeVersions(editor: GraphEditor): Promise<void> {
  const base: GraphOp[] = [
    { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
    { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
    { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
    { op: "add_edge", edge: { id: "e1", from: "src", to: "eng", kind: "required", enabled: true } },
    { op: "add_edge", edge: { id: "e2", from: "eng", to: "snk", kind: "required", enabled: true } },
  ];
  const v1 = await editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: base });
  assert.equal(v1.ok, true);
  const v2 = await editor.apply("g", {
    baseVersion: 1,
    idempotencyKey: "k2",
    ops: [{ op: "update_graph_meta", patch: { name: "改名 v2" } }],
  });
  assert.equal(v2.ok, true);
  const v3 = await editor.apply("g", {
    baseVersion: 2,
    idempotencyKey: "k3",
    ops: [{ op: "instantiate_prefab", uid: "extra", prefabId: "builtin:reader" }],
  });
  assert.equal(v3.ok, true);
}

test("restoreVersion：追加递增版本，内容精确回到目标版本", async () => {
  const e = env();
  try {
    await buildThreeVersions(e.editor);
    const res = await e.editor.restoreVersion("g", {
      baseVersion: 3,
      targetVersion: 1,
      idempotencyKey: "r1",
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.restoredFrom, 1);
    assert.equal(res.version, 4);
    assert.equal(res.graph.version, 4);
    assert.equal(res.graph.name, "g", "v1 的 name 无自定义，应为图 id");
    assert.equal(Object.keys(res.graph.nodes).length, 3, "v1 只有 3 个节点");
    assert.equal(e.store.loadTopology("g")?.version, 4);
    assert.equal(e.store.listVersions("g").length, 4, "历史版本只增不删");
  } finally {
    e.cleanup();
  }
});

test("restoreVersion：409 乐观锁冲突不覆盖历史", async () => {
  const e = env();
  try {
    await buildThreeVersions(e.editor);
    const res = await e.editor.restoreVersion("g", {
      baseVersion: 1,
      targetVersion: 2,
      idempotencyKey: "r-conflict",
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 409);
    assert.equal(res.currentVersion, 3);
    assert.equal(e.store.loadTopology("g")?.version, 3);
  } finally {
    e.cleanup();
  }
});

test("restoreVersion：幂等键重放返回当时版本", async () => {
  const e = env();
  try {
    await buildThreeVersions(e.editor);
    const req = { baseVersion: 3, targetVersion: 1, idempotencyKey: "r-idem" };
    const first = await e.editor.restoreVersion("g", req);
    const second = await e.editor.restoreVersion("g", req);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    if (!first.ok || !second.ok) return;
    assert.equal(second.deduplicated, true);
    assert.equal(second.version, first.version);
    assert.equal(e.store.listVersions("g").length, 4, "幂等重放不得再增版本");
  } finally {
    e.cleanup();
  }
});

test("restoreVersion：未知目标版本抛 ResourceNotFoundError", async () => {
  const e = env();
  try {
    await buildThreeVersions(e.editor);
    await assert.rejects(
      () => e.editor.restoreVersion("g", { baseVersion: 3, targetVersion: 999, idempotencyKey: "r-404" }),
      (err: unknown) => err instanceof ResourceNotFoundError,
    );
  } finally {
    e.cleanup();
  }
});

test("restoreVersion：目标历史版本引用已删预制件 → 422 且不落坏图", async () => {
  const e = env();
  try {
    await buildThreeVersions(e.editor);
    const broken = structuredClone(e.store.loadTopology("g")!);
    broken.nodes.eng.prefabId = "ws:deleted";
    broken.version = 4;
    e.store.commitVersion(broken, { timestamp: 2, message: "broken" });

    const res = await e.editor.restoreVersion("g", {
      baseVersion: 4,
      targetVersion: 4,
      idempotencyKey: "r-bad",
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 422);
    assert.ok(res.diagnostics.some((d) => d.code === "E09_missing_prefab"));
    assert.equal(e.store.loadTopology("g")?.version, 4, "坏图不得被恢复覆盖");
  } finally {
    e.cleanup();
  }
});
