/**
 * 监督扩散实验：用真实 GraphEditor.apply 验证跨芯片层级结构不变量。
 *
 * 这些用例不是 UI 字符串门禁，而是直接让图编辑内核试演/落盘：
 * - AI 助手全局唯一、不能进芯片（含深层）；
 * - 指挥官跨层编号唯一；
 * - 跨层 parent/level 与 worker owner 的谱系约束；
 * - 合法 3 层嵌套可落盘，archived assistant 不参与唯一性。
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  GraphTopologyDef,
  NodeConfig,
  NodeInstanceDef,
  NodePrimitive,
} from "@calcite/contract";
import { GraphEditor, GraphPackageStore, collectAuthorityTree } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

const workspaces: string[] = [];
after(() => {
  for (const workspace of workspaces) rmSync(workspace, { recursive: true, force: true });
});

function makeEditor(): { editor: GraphEditor; prefabs: PrefabRegistry; ws: string } {
  const ws = mkdtempSync(join(tmpdir(), "calcite-supervision-experiment-"));
  workspaces.push(ws);
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  return {
    editor: new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 }),
    prefabs,
    ws,
  };
}

function makeNode(
  uid: string,
  primitive: NodePrimitive,
  overrides: Partial<NodeConfig> = {},
  prefabId?: string,
): NodeInstanceDef {
  return {
    uid,
    ...(prefabId !== undefined ? { prefabId } : {}),
    primitive,
    overrides,
    lifecycle: "active",
    execMode: "active",
  };
}

function commanderNode(uid: string, commanderId: string, level?: number, parent?: string): NodeInstanceDef {
  return makeNode(uid, "worker", {
    label: uid,
    authority: {
      role: "commander",
      commanderId,
      ...(level !== undefined ? { level } : {}),
      ...(parent !== undefined ? { parentCommanderId: parent } : {}),
    },
  }, "builtin:commander");
}

function assistantNode(uid: string): NodeInstanceDef {
  return makeNode(uid, "worker", { label: uid }, "builtin:ai-assistant");
}

function chamberNode(uid: string, inlineGraph: GraphTopologyDef): NodeInstanceDef {
  return makeNode(uid, "subgraph", {
    label: uid,
    subgraph: {
      mode: "chamber",
      targetGraphId: "",
      inputMap: {},
      outputMap: {},
      inlineGraph,
    },
  }, "builtin:chamber");
}

function graph(id: string, nodes: Record<string, NodeInstanceDef>): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes,
    edges: {},
  };
}

function codes(result: unknown): string[] {
  const diagnostics = (result as { diagnostics?: Array<{ code: string }> }).diagnostics ?? [];
  return diagnostics.map((diag) => diag.code);
}

async function instantiateBase(
  editor: GraphEditor,
  ops: Array<Record<string, unknown>>,
): Promise<{ ok: boolean; version?: number; diagnostics?: Array<{ code: string }> }> {
  return editor.apply("g_supervision", {
    baseVersion: 0,
    idempotencyKey: `base-${Math.random().toString(36).slice(2)}`,
    ops: ops as never,
  });
}

test("真实图内核：第二个 active AI 助手被拒绝（E_ASSISTANT_DUPLICATE）", async () => {
  const { editor } = makeEditor();
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "asst1", prefabId: "builtin:ai-assistant" },
  ]);
  assert.equal(base.ok, true);
  if (!base.ok) return;
  const second = await editor.apply("g_supervision", {
    baseVersion: base.version!,
    idempotencyKey: "second-assistant",
    ops: [{ op: "instantiate_prefab", uid: "asst2", prefabId: "builtin:ai-assistant" }],
  });
  assert.equal(second.ok, false);
  assert.ok(codes(second).includes("E_ASSISTANT_DUPLICATE"));
});

test("真实图内核：archived assistant 不占唯一名额，可在归档后新建一个", async () => {
  const { editor } = makeEditor();
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "asst1", prefabId: "builtin:ai-assistant" },
  ]);
  assert.equal(base.ok, true);
  if (!base.ok) return;
  const archived = await editor.apply("g_supervision", {
    baseVersion: base.version!,
    idempotencyKey: "archive-assistant",
    ops: [{ op: "archive_node", uid: "asst1", reason: "替换助手" }],
  });
  assert.equal(archived.ok, true);
  if (!archived.ok) return;
  const second = await editor.apply("g_supervision", {
    baseVersion: archived.version!,
    idempotencyKey: "new-assistant",
    ops: [{ op: "instantiate_prefab", uid: "asst2", prefabId: "builtin:ai-assistant" }],
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.graph?.nodes.asst2?.lifecycle, "active");
});

test("真实图内核：第二个 builtin:commander 自动顺延为 C-02，不再撞默认 C-01", async () => {
  const { editor } = makeEditor();
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "c1", prefabId: "builtin:commander" },
  ]);
  assert.equal(base.ok, true);
  if (!base.ok) return;
  const second = await editor.apply("g_supervision", {
    baseVersion: base.version!,
    idempotencyKey: "second-commander",
    ops: [{ op: "instantiate_prefab", uid: "c2", prefabId: "builtin:commander" }],
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.graph?.nodes.c2?.overrides.authority?.commanderId, "C-02");
  assert.equal(second.graph?.nodes.c2?.overrides.authority?.level, 1);
});

test("真实图内核：显式写死重复 commanderId → E_COMMANDER_DUPLICATE", async () => {
  const { editor } = makeEditor();
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "c1", prefabId: "builtin:commander" },
  ]);
  assert.equal(base.ok, true);
  if (!base.ok) return;
  const second = await editor.apply("g_supervision", {
    baseVersion: base.version!,
    idempotencyKey: "explicit-duplicate-commander",
    ops: [
      {
        op: "instantiate_prefab",
        uid: "c2",
        prefabId: "builtin:commander",
        overrides: { authority: { role: "commander", commanderId: "C-01", level: 1 } },
      },
    ],
  });
  assert.equal(second.ok, false);
  assert.ok(codes(second).includes("E_COMMANDER_DUPLICATE"));
});

test("真实图内核：合法 3 层芯片指挥链可落盘，权威树能看到整条路径", async () => {
  const { editor, prefabs } = makeEditor();
  const deepest = graph("chip_b_inline", {
    "C-01-01-01": commanderNode("C-01-01-01", "C-01-01-01", 3, "C-01-01"),
  });
  const level2 = graph("chip_a_inline", {
    "C-01-01": commanderNode("C-01-01", "C-01-01", 2, "C-01"),
    chip_b: chamberNode("chip_b", deepest),
  });
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "C-01", prefabId: "builtin:commander" },
    { op: "instantiate_prefab", uid: "chip_a", prefabId: "builtin:chamber" },
  ]);
  assert.equal(base.ok, true);
  if (!base.ok) return;
  const patched = await editor.apply("g_supervision", {
    baseVersion: base.version!,
    idempotencyKey: "nested-three-level",
    ops: [
      {
        op: "patch_node_overrides",
        uid: "chip_a",
        patch: {
          subgraph: {
            mode: "chamber",
            targetGraphId: "",
            inputMap: {},
            outputMap: {},
            inlineGraph: level2,
          },
        },
      },
    ],
  });
  assert.equal(patched.ok, true);
  if (!patched.ok) return;
  const records = collectAuthorityTree(patched.graph!, prefabs);
  const deepestCommander = records.find((record) => record.commanderId === "C-01-01-01");
  assert.ok(deepestCommander);
  assert.deepEqual(deepestCommander!.path, ["chip_a", "chip_b", "C-01-01-01"]);
  assert.equal(deepestCommander!.level, 3);
  assert.equal(records.filter((record) => record.role === "commander").length, 3);
});

test("真实图内核：深层芯片内 assistant → E_ASSISTANT_IN_CHAMBER", async () => {
  const { editor } = makeEditor();
  const deepest = graph("chip_b_inline", {
    asst_deep: assistantNode("asst_deep"),
  });
  const level2 = graph("chip_a_inline", {
    chip_b: chamberNode("chip_b", deepest),
  });
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "chip_a", prefabId: "builtin:chamber" },
  ]);
  assert.equal(base.ok, true);
  if (!base.ok) return;
  const patched = await editor.apply("g_supervision", {
    baseVersion: base.version!,
    idempotencyKey: "deep-assistant",
    ops: [
      {
        op: "patch_node_overrides",
        uid: "chip_a",
        patch: {
          subgraph: {
            mode: "chamber",
            targetGraphId: "",
            inputMap: {},
            outputMap: {},
            inlineGraph: level2,
          },
        },
      },
    ],
  });
  assert.equal(patched.ok, false);
  assert.ok(codes(patched).includes("E_ASSISTANT_IN_CHAMBER"));
});

test("真实图内核：跨芯片 level 不连续 → E_COMMANDER_LEVEL_MISMATCH", async () => {
  const { editor } = makeEditor();
  const inline = graph("chip_level_inline", {
    "C-01-01": commanderNode("C-01-01", "C-01-01", 3, "C-01"),
  });
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "C-01", prefabId: "builtin:commander" },
    { op: "instantiate_prefab", uid: "chip_level", prefabId: "builtin:chamber" },
  ]);
  assert.equal(base.ok, true);
  if (!base.ok) return;
  const patched = await editor.apply("g_supervision", {
    baseVersion: base.version!,
    idempotencyKey: "level-mismatch",
    ops: [
      {
        op: "patch_node_overrides",
        uid: "chip_level",
        patch: {
          subgraph: {
            mode: "chamber",
            targetGraphId: "",
            inputMap: {},
            outputMap: {},
            inlineGraph: inline,
          },
        },
      },
    ],
  });
  assert.equal(patched.ok, false);
  assert.ok(codes(patched).includes("E_COMMANDER_LEVEL_MISMATCH"));
});

test("真实图内核：worker 的 ownerCommanderId 不存在 → E_OWNER_COMMANDER_MISSING", async () => {
  const { editor } = makeEditor();
  const base = await instantiateBase(editor, [
    { op: "instantiate_prefab", uid: "C-01", prefabId: "builtin:commander" },
    {
      op: "add_custom_node",
      uid: "worker_orphan",
      primitive: "worker",
      config: { label: "孤儿工人", authority: { role: "worker", ownerCommanderId: "C-99" } },
    },
  ]);
  assert.equal(base.ok, false);
  assert.ok(codes(base).includes("E_OWNER_COMMANDER_MISSING"));
});