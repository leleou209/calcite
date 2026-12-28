/**
 * 监督扩散：跨芯片层权威树与非法结构诊断单元测试。
 *
 * 覆盖：有效两层芯片 / assistant 进入芯片 / assistant 全局重复 /
 * 指挥官编号跨层重复 / 父级缺失 / 层级不匹配 / 角色配置错配 /
 * GraphEditor.apply 阻断把 assistant 封装进芯片。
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
import {
  GraphEditor,
  GraphPackageStore,
  collectAuthorityTree,
  diagnoseAuthorityTree,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

const sharedWorkspace = mkdtempSync(join(tmpdir(), "calcite-authority-tree-"));
const prefabs = new PrefabRegistry({ workspaceDir: sharedWorkspace });
prefabs.loadAll();
after(() => rmSync(sharedWorkspace, { recursive: true, force: true }));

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

function commanderNode(
  uid: string,
  commanderId: string,
  level?: number,
  parentCommanderId?: string,
): NodeInstanceDef {
  return makeNode(uid, "worker", {
    label: uid,
    authority: {
      role: "commander",
      commanderId,
      ...(level !== undefined ? { level } : {}),
      ...(parentCommanderId !== undefined ? { parentCommanderId } : {}),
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

function makeTopology(
  id: string,
  nodes: Record<string, NodeInstanceDef>,
): GraphTopologyDef {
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

function codes(root: GraphTopologyDef): string[] {
  return diagnoseAuthorityTree(root, prefabs).map((diag) => diag.code);
}

// ═══════════════════════════════════════════════════════════
// 1. 有效两层 chamber：无诊断，路径/inChamber/commander 元数据正确
// ═══════════════════════════════════════════════════════════

test("有效两层 chamber（根 C-01 + 内层 C-01-01, parent C-01, level 2）无诊断", () => {
  const inline = makeTopology("chip_valid_inline", {
    "C-01-01": commanderNode("C-01-01", "C-01-01", 2, "C-01"),
  });
  const root = makeTopology("root_valid", {
    "C-01": commanderNode("C-01", "C-01", 1),
    chip_valid: chamberNode("chip_valid", inline),
  });

  assert.deepEqual(diagnoseAuthorityTree(root, prefabs), []);

  const records = collectAuthorityTree(root, prefabs);
  assert.equal(records.length, 3);
  const rootCommander = records.find((record) => record.nodeUid === "C-01")!;
  assert.deepEqual(rootCommander.path, ["C-01"]);
  assert.equal(rootCommander.graphId, "root_valid");
  assert.equal(rootCommander.inChamber, false);
  assert.equal(rootCommander.role, "commander");

  const inner = records.find((record) => record.nodeUid === "C-01-01")!;
  assert.deepEqual(inner.path, ["chip_valid", "C-01-01"]);
  assert.equal(inner.graphId, "chip_valid_inline");
  assert.equal(inner.inChamber, true);
  assert.equal(inner.commanderId, "C-01-01");
  assert.equal(inner.parentCommanderId, "C-01");
  assert.equal(inner.level, 2);
});

// ═══════════════════════════════════════════════════════════
// 2. assistant 不能进入芯片；archived 不参与
// ═══════════════════════════════════════════════════════════

test("芯片 inlineGraph 内的 active assistant → E_ASSISTANT_IN_CHAMBER（含路径与 uid）", () => {
  const inline = makeTopology("chip_with_assistant_inline", {
    asst_in: assistantNode("asst_in"),
  });
  const root = makeTopology("root_assistant_in_chip", {
    chip_dev: chamberNode("chip_dev", inline),
  });

  const diagnostics = diagnoseAuthorityTree(root, prefabs);
  assert.deepEqual(
    diagnostics.map((diag) => diag.code),
    ["E_ASSISTANT_IN_CHAMBER"],
  );
  const diag = diagnostics[0]!;
  assert.equal(diag.severity, "error");
  assert.equal(diag.nodeId, "asst_in");
  assert.match(diag.message, /asst_in/);
  assert.match(diag.message, /chip_dev\.asst_in/);
});

test("archived assistant 位于芯片内不参与唯一性判定，也不产生诊断", () => {
  const archived = assistantNode("asst_archived");
  archived.lifecycle = "archived";
  const inline = makeTopology("chip_archived_inline", {
    asst_archived: archived,
  });
  const root = makeTopology("root_archived_assistant", {
    chip_dev: chamberNode("chip_dev", inline),
  });

  assert.deepEqual(diagnoseAuthorityTree(root, prefabs), []);
});

test("根 assistant + 芯片内 assistant → E_ASSISTANT_DUPLICATE 且内层报 E_ASSISTANT_IN_CHAMBER", () => {
  const inline = makeTopology("chip_dup_assistant_inline", {
    asst_in: assistantNode("asst_in"),
  });
  const root = makeTopology("root_dup_assistant", {
    asst_root: assistantNode("asst_root"),
    chip_dev: chamberNode("chip_dev", inline),
  });

  const diagnostics = diagnoseAuthorityTree(root, prefabs);
  const found = diagnostics.map((diag) => diag.code);
  assert.ok(found.includes("E_ASSISTANT_DUPLICATE"));
  assert.ok(found.includes("E_ASSISTANT_IN_CHAMBER"));
  assert.equal(found.filter((code) => code === "E_ASSISTANT_DUPLICATE").length, 1);

  const duplicate = diagnostics.find((diag) => diag.code === "E_ASSISTANT_DUPLICATE")!;
  assert.equal(duplicate.nodeId, "asst_in");
  assert.match(duplicate.message, /asst_root/);
  assert.match(duplicate.message, /chip_dev\.asst_in/);
});

// ═══════════════════════════════════════════════════════════
// 3. 指挥官指挥链：跨层重复 / 父级缺失 / 层级不匹配
// ═══════════════════════════════════════════════════════════

test("根与芯片内层使用同一 commanderId C-01 → E_COMMANDER_DUPLICATE", () => {
  const inline = makeTopology("chip_dup_commander_inline", {
    inner_commander: commanderNode("inner_commander", "C-01", 2, "C-01"),
  });
  const root = makeTopology("root_dup_commander", {
    "C-01": commanderNode("C-01", "C-01", 1),
    chip_dev: chamberNode("chip_dev", inline),
  });

  const diagnostics = diagnoseAuthorityTree(root, prefabs);
  assert.deepEqual(
    diagnostics.map((diag) => diag.code),
    ["E_COMMANDER_DUPLICATE"],
  );
  const diag = diagnostics[0]!;
  assert.equal(diag.nodeId, "inner_commander");
  assert.match(diag.message, /C-01/);
  assert.match(diag.message, /chip_dev\.inner_commander/);
});

test("内层指挥官 parentCommanderId 指向芯片外不存在的编号 → E_COMMANDER_PARENT_MISSING", () => {
  const inline = makeTopology("chip_missing_parent_inline", {
    orphan: commanderNode("orphan", "C-01-01", 2, "C-99"),
  });
  const root = makeTopology("root_missing_parent", {
    "C-01": commanderNode("C-01", "C-01", 1),
    chip_dev: chamberNode("chip_dev", inline),
  });

  const diagnostics = diagnoseAuthorityTree(root, prefabs);
  assert.deepEqual(
    diagnostics.map((diag) => diag.code),
    ["E_COMMANDER_PARENT_MISSING"],
  );
  assert.equal(diagnostics[0]!.nodeId, "orphan");
  assert.match(diagnostics[0]!.message, /C-99/);
  assert.match(diagnostics[0]!.message, /chip_dev\.orphan/);
});

test("内层 level 不等于父 level + 1 → E_COMMANDER_LEVEL_MISMATCH；level 缺失不误伤", () => {
  const noLevelCommander = makeNode("no_level", "worker", {
    label: "无层级指挥官",
    authority: {
      role: "commander",
      commanderId: "C-01-02",
      parentCommanderId: "C-01",
    },
  });
  const inline = makeTopology("chip_level_inline", {
    bad_level: commanderNode("bad_level", "C-01-01", 3, "C-01"),
    no_level: noLevelCommander,
  });
  const root = makeTopology("root_level_mismatch", {
    "C-01": commanderNode("C-01", "C-01", 1),
    chip_dev: chamberNode("chip_dev", inline),
  });

  const diagnostics = diagnoseAuthorityTree(root, prefabs);
  assert.deepEqual(
    diagnostics.map((diag) => diag.code),
    ["E_COMMANDER_LEVEL_MISMATCH"],
  );
  assert.equal(diagnostics[0]!.nodeId, "bad_level");
  assert.match(diagnostics[0]!.message, /层级为 3/);
  assert.match(diagnostics[0]!.message, /1 \+ 1 = 2/);
});

// ═══════════════════════════════════════════════════════════
// 4. 角色配置错配
// ═══════════════════════════════════════════════════════════

test("普通节点携带 commander 配置块、指挥官缺 commanderId → E_AUTHORITY_ROLE_MISMATCH", () => {
  const normalWithCommanderState = makeNode("worker_x", "worker", {
    label: "普通工人",
    authority: { role: "worker" },
    commander: { plan: "不该出现在普通节点" },
  }, "builtin:engineer");
  const commanderWithoutId = makeNode("commander_no_id", "worker", {
    label: "缺编号指挥官",
    authority: { role: "commander", level: 1 },
  });
  const root = makeTopology("root_role_mismatch", {
    worker_x: normalWithCommanderState,
    commander_no_id: commanderWithoutId,
  });

  const diagnostics = diagnoseAuthorityTree(root, prefabs);
  assert.ok(diagnostics.every((diag) => diag.code === "E_AUTHORITY_ROLE_MISMATCH"));
  assert.equal(diagnostics.length, 2);
  assert.deepEqual(
    diagnostics.map((diag) => diag.nodeId).sort(),
    ["commander_no_id", "worker_x"],
  );
  assert.ok(diagnostics.some((diag) => /commander 运行时配置块/.test(diag.message)));
  assert.ok(diagnostics.some((diag) => /缺少 commanderId/.test(diag.message)));
});

test("worker ownerCommanderId 指向不存在的指挥官 → E_OWNER_COMMANDER_MISSING", () => {
  const root = makeTopology("root_owner_missing", {
    "C-01": commanderNode("C-01", "C-01", 1),
    worker_orphan: makeNode("worker_orphan", "worker", {
      label: "孤儿工人",
      authority: { role: "worker", ownerCommanderId: "C-99" },
    }),
  });
  const diagnostics = diagnoseAuthorityTree(root, prefabs);
  assert.deepEqual(
    diagnostics.map((diag) => diag.code),
    ["E_OWNER_COMMANDER_MISSING"],
  );
  assert.equal(diagnostics[0]!.nodeId, "worker_orphan");
  assert.match(diagnostics[0]!.message, /C-99/);
});

test("共享节点 LCA：owner 是共享者共同上级时通过", () => {
  const root = makeTopology("root_shared_valid", {
    "C-01": commanderNode("C-01", "C-01", 1),
    "C-01-01": commanderNode("C-01-01", "C-01-01", 2, "C-01"),
    "C-01-02": commanderNode("C-01-02", "C-01-02", 2, "C-01"),
    shared: makeNode("shared", "script", {
      label: "共享产物",
      sharedNode: {
        ownerCommanderId: "C-01",
        sharerCommanderIds: ["C-01-01", "C-01-02"],
        mode: "read",
      },
    }),
  });
  assert.deepEqual(diagnoseAuthorityTree(root, prefabs), []);
});

test("共享节点 LCA：owner 不在共享者谱系 / owner 缺失 / owner 同时是共享者 → 拒绝", () => {
  const notLca = makeTopology("root_shared_not_lca", {
    "C-01": commanderNode("C-01", "C-01", 1),
    "C-02": commanderNode("C-02", "C-02", 1),
    "C-01-01": commanderNode("C-01-01", "C-01-01", 2, "C-01"),
    shared_bad: makeNode("shared_bad", "script", {
      sharedNode: { ownerCommanderId: "C-02", sharerCommanderIds: ["C-01-01"] },
    }),
  });
  assert.ok(diagnoseAuthorityTree(notLca, prefabs).some((diag) => diag.code === "E_SHARED_OWNER_NOT_LCA"));

  const missing = makeTopology("root_shared_missing", {
    "C-01": commanderNode("C-01", "C-01", 1),
    shared_missing: makeNode("shared_missing", "script", {
      sharedNode: { ownerCommanderId: "C-99", sharerCommanderIds: ["C-98"] },
    }),
  });
  const missingCodes = diagnoseAuthorityTree(missing, prefabs).map((diag) => diag.code);
  assert.ok(missingCodes.includes("E_SHARED_OWNER_MISSING"));
  assert.ok(missingCodes.includes("E_SHARED_SHARER_MISSING"));

  const ownerIsSharer = makeTopology("root_shared_owner_sharer", {
    "C-01": commanderNode("C-01", "C-01", 1),
    shared_self: makeNode("shared_self", "script", {
      sharedNode: { ownerCommanderId: "C-01", sharerCommanderIds: ["C-01"] },
    }),
  });
  assert.ok(
    diagnoseAuthorityTree(ownerIsSharer, prefabs).some(
      (diag) => diag.code === "E_SHARED_OWNER_IS_SHARER",
    ),
  );
});

// ═══════════════════════════════════════════════════════════
// 5. GraphEditor.apply 集成：patch 含 assistant 的 chamber → 422
// ═══════════════════════════════════════════════════════════

test("GraphEditor.apply 拒绝把 assistant 封装进芯片 inlineGraph（422 + E_ASSISTANT_IN_CHAMBER）", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-authority-editor-"));
  try {
    const editorPrefabs = new PrefabRegistry({ workspaceDir: ws });
    editorPrefabs.loadAll();
    const store = new GraphPackageStore(ws);
    const editor = new GraphEditor({
      store,
      prefabs: editorPrefabs,
      now: () => 1_700_000_000_000,
    });

    const created = await editor.apply("g_authority", {
      baseVersion: 0,
      idempotencyKey: "authority-base",
      ops: [{ op: "instantiate_prefab", uid: "chip_dev", prefabId: "builtin:chamber" }],
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.version, 1);

    const inlineGraph = makeTopology("chip_dev_inline", {
      asst_in: assistantNode("asst_in"),
    });
    const rejected = await editor.apply("g_authority", {
      baseVersion: 1,
      idempotencyKey: "authority-patch",
      ops: [
        {
          op: "patch_node_overrides",
          uid: "chip_dev",
          patch: {
            subgraph: {
              mode: "chamber",
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              inlineGraph,
            },
          },
        },
      ],
    });

    if (rejected.ok || rejected.code !== 422) {
      assert.fail(`预期 422，实际 ${JSON.stringify(rejected).slice(0, 300)}`);
    }
    assert.ok(
      rejected.diagnostics.some((diag) => diag.code === "E_ASSISTANT_IN_CHAMBER"),
      `诊断应包含 E_ASSISTANT_IN_CHAMBER：${rejected.diagnostics.map((diag) => diag.code).join(", ")}`,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});