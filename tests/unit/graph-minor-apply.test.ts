/**
 * 小变化（minor apply）回归：版本号只由用户显式确认推进。
 *
 * 语义（2026-12-07 用户定调）：
 * - `mode: "version"`（默认）= 生成不可变版本，版本号 +1；
 * - `mode: "minor"` = 就地覆盖 graph.json，版本号不变，只追加 versions/minor.jsonl；
 * - 幂等键在小变化上仍生效（去重时回读当前轻拓扑，而不是不存在的 versions/<v>.json）。
 *
 * —— 小P
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import type { GraphOp } from "@calcite/contract";

function env(): { ws: string; store: GraphPackageStore; editor: GraphEditor; cleanup: () => void } {
  const ws = mkdtempSync(join(tmpdir(), "calcite-minor-"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  return { ws, store, editor, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

const BASE: GraphOp[] = [
  { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
  { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
  { op: "add_edge", edge: { id: "e1", from: "src", to: "snk", kind: "required", enabled: true } },
];

test("minor apply：就地生效但版本号不变、不写版本快照，只追加 minor.jsonl", async () => {
  const e = env();
  try {
    const v1 = await e.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: BASE });
    assert.equal(v1.ok, true);
    assert.equal(v1.ok && v1.version, 1);

    const minor = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-minor-1",
      mode: "minor",
      message: "AI 小变化",
      ops: [{ op: "patch_node_overrides", uid: "src", patch: { label: "小变化标题" } }],
    });
    assert.equal(minor.ok, true);
    assert.equal(minor.ok && minor.version, 1, "版本号必须保持不变");
    assert.equal(minor.ok && minor.minor, true);
    assert.equal(minor.ok && minor.minorSeq, 1);

    const topology = e.store.loadTopology("g")!;
    assert.equal(topology.version, 1);
    assert.equal(topology.nodes.src?.overrides.label, "小变化标题", "graph.json 必须已就地更新");

    const versionFiles = readdirSync(join(e.ws, ".calcite", "graphs", "g", "versions")).filter((f) => /^\d+\.json$/.test(f));
    assert.deepEqual(versionFiles, ["1.json"], "minor 不得生成新的版本快照");
    assert.ok(existsSync(join(e.ws, ".calcite", "graphs", "g", "versions", "minor.jsonl")));
    const index = JSON.parse(readFileSync(join(e.ws, ".calcite", "graphs", "g", "versions", "index.json"), "utf8")) as { versions: unknown[] };
    assert.equal(index.versions.length, 1, "版本索引不变");
  } finally {
    e.cleanup();
  }
});

test("minor apply：幂等键去重回读当前拓扑；随后用户确认仍能正常推进版本", async () => {
  const e = env();
  try {
    await e.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: BASE });
    await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-minor",
      mode: "minor",
      ops: [{ op: "patch_node_overrides", uid: "snk", patch: { label: "A" } }],
    });

    const dup = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-minor",
      mode: "minor",
      ops: [{ op: "patch_node_overrides", uid: "snk", patch: { label: "B" } }],
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.ok && dup.deduplicated, true, "同幂等键必须去重");
    assert.equal(dup.ok && dup.minor, true);
    assert.equal(dup.ok && dup.graph.nodes.snk?.overrides.label, "A", "去重时回读当前内容，不重复应用新 ops");

    const bumped = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-user-confirm",
      ops: [{ op: "update_graph_meta", patch: { name: "用户确认的版本" } }],
    });
    assert.equal(bumped.ok, true);
    assert.equal(bumped.ok && bumped.version, 2, "用户显式确认才推进版本");
    const v2 = e.store.loadVersion("g", 2)!;
    assert.equal(v2.nodes.snk?.overrides.label, "A", "新版本必须包含此前的小变化");
    assert.equal(v2.name, "用户确认的版本");
  } finally {
    e.cleanup();
  }
});
