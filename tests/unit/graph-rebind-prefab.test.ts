/** W2-4：GraphOp.rebind_node_prefab 单元测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import type { GraphOp, GraphValidationError } from "@calcite/contract";

function env(): { ws: string; prefabs: PrefabRegistry; editor: GraphEditor; cleanup: () => void } {
  const ws = mkdtempSync(join(tmpdir(), "calcite-rebind-"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  return { ws, prefabs, editor, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

async function makeVariant(prefabs: PrefabRegistry): Promise<void> {
  prefabs.save({
    id: "ws:qa-eng",
    name: "QA 工程师",
    description: "QA 变体",
    icon: "wrench",
    primitive: "worker",
    category: "custom",
    defaults: { label: "QA 工程师", persona: "qa-persona", toolMode: "readonly", tools: ["read"] },
  });
}

async function buildGraph(editor: GraphEditor): Promise<void> {
  const res = await editor.apply("g", {
    baseVersion: 0,
    idempotencyKey: "k1",
    ops: [
      { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer", overrides: { label: "QA 工程师", persona: "custom", model: "m1" } },
      { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
      { op: "add_edge", edge: { id: "e1", from: "eng", to: "snk", kind: "required", enabled: true } },
    ],
  });
  assert.equal(res.ok, true);
}

test("rebind：切到同类 Variant 并清理与默认值重合的 overrides", async () => {
  const e = env();
  try {
    await makeVariant(e.prefabs);
    await buildGraph(e.editor);
    const res = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "rebind-1",
      ops: [{ op: "rebind_node_prefab", uid: "eng", prefabId: "ws:qa-eng" }],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const top = e.editor.load("g")!;
    assert.equal(top.nodes.eng.prefabId, "ws:qa-eng");
    assert.equal(top.nodes.eng.syncedPrefabVersion, 1);
    assert.equal(top.nodes.eng.overrides.label, undefined, "与目标默认值重合的 label 被清理");
    assert.equal(top.nodes.eng.overrides.persona, "custom", "不同值保留");
    assert.equal(top.nodes.eng.overrides.model, "m1", "不同值保留");
  } finally {
    e.cleanup();
  }
});

test("rebind：clearMatchingOverrides=false 保留全部 overrides", async () => {
  const e = env();
  try {
    await makeVariant(e.prefabs);
    await buildGraph(e.editor);
    const res = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "rebind-2",
      ops: [{ op: "rebind_node_prefab", uid: "eng", prefabId: "ws:qa-eng", clearMatchingOverrides: false }],
    });
    assert.equal(res.ok, true);
    const top = e.editor.load("g")!;
    assert.equal(top.nodes.eng.overrides.label, "QA 工程师");
    assert.equal(top.nodes.eng.overrides.persona, "custom");
  } finally {
    e.cleanup();
  }
});

test("rebind：跨原语（worker→judge）422 拒绝", async () => {
  const e = env();
  try {
    await buildGraph(e.editor);
    const res = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "rebind-3",
      ops: [{ op: "rebind_node_prefab", uid: "eng", prefabId: "builtin:inspector" }],
    });
    assert.equal(res.ok, false);
    if (!res.ok && res.code === 422) {
      assert.ok(res.diagnostics.some((d) => d.code === "E_rebind_primitive_mismatch"));
    } else {
      assert.fail("应为 422");
    }
    assert.equal(e.editor.load("g")?.nodes.eng.prefabId, "builtin:engineer");
  } finally {
    e.cleanup();
  }
});

test("rebind：未知 prefabId → 422 E01_unknown_prefab", async () => {
  const e = env();
  try {
    await buildGraph(e.editor);
    const res = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "rebind-4",
      ops: [{ op: "rebind_node_prefab", uid: "eng", prefabId: "ws:nope" }],
    });
    assert.equal(res.ok, false);
    if (!res.ok && res.code === 422) {
      assert.ok(res.diagnostics.some((d) => d.code === "E01_unknown_prefab"));
    } else {
      assert.fail("应为 422");
    }
  } finally {
    e.cleanup();
  }
});

test("rebind：Unpack 解绑展平生效配置并清除 prefabId", async () => {
  const e = env();
  try {
    await buildGraph(e.editor);
    const res = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "rebind-5",
      ops: [{ op: "rebind_node_prefab", uid: "eng", prefabId: undefined }],
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const node = e.editor.load("g")!.nodes.eng;
    assert.equal(node.prefabId, undefined);
    assert.equal(node.syncedPrefabVersion, undefined);
    assert.equal(node.overrides.persona, "custom");
    assert.equal(node.overrides.model, "m1");
    assert.equal(typeof node.overrides.toolMode, "string", "完整生效配置已展平");
  } finally {
    e.cleanup();
  }
});

test("rebind：未知节点 → 422 E_rebind_missing_node", async () => {
  const e = env();
  try {
    await buildGraph(e.editor);
    const res = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "rebind-6",
      ops: [{ op: "rebind_node_prefab", uid: "ghost", prefabId: "builtin:engineer" }],
    });
    assert.equal(res.ok, false);
    if (!res.ok && res.code === 422) {
      assert.ok(res.diagnostics.some((d) => d.code === "E_rebind_missing_node"));
    } else {
      assert.fail("应为 422");
    }
  } finally {
    e.cleanup();
  }
});
