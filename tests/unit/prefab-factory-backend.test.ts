/**
 * Track 1A：Node & Prefab Factory 后端契约、PrefabRegistry 与 Unity Chamber/Pack/Unpack 单元测试。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PrefabError,
  resolvePrefabAssetKind,
  type GraphLayoutDef,
  type GraphTopologyDef,
  type NodeInstanceDef,
  type NodePrefabDef,
  type PrefabPackDef,
  type PrefabPresentationDefaults,
} from "@calcite/contract";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

function createEnv() {
  const ws = mkdtempSync(join(tmpdir(), "calcite-prefab-factory-"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  return {
    ws,
    prefabs,
    store,
    editor,
    cleanup: () => rmSync(ws, { recursive: true, force: true }),
  };
}

function makeChamberTopology(id: string, workerPersona: string): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: `Chamber ${id}`,
    profileTags: [],
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: {
      __chamber_in__: {
        uid: "__chamber_in__",
        primitive: "source",
        overrides: { label: "入口总排", toolMode: "none" },
        lifecycle: "active",
        execMode: "active",
      },
      w1: {
        uid: "w1",
        prefabId: "builtin:engineer",
        primitive: "worker",
        overrides: { label: "内部工位", persona: workerPersona },
        lifecycle: "active",
        execMode: "active",
      },
      __chamber_out__: {
        uid: "__chamber_out__",
        primitive: "sink",
        overrides: { label: "出口总排", toolMode: "none" },
        lifecycle: "active",
        execMode: "active",
      },
    },
    edges: {
      e1: { id: "e1", from: "__chamber_in__", to: "w1", kind: "required", enabled: true },
      e2: { id: "e2", from: "w1", to: "__chamber_out__", kind: "required", enabled: true },
    },
  };
}

function makeChamberLayout(graphId: string, w1X: number): GraphLayoutDef {
  return {
    schemaVersion: 1,
    graphId,
    nodes: {
      __chamber_in__: { x: 40, y: 120, w: 180, h: 90 },
      w1: { x: w1X, y: 120, w: 260, h: 140 },
      __chamber_out__: { x: 620, y: 120, w: 180, h: 90 },
    },
  };
}

// ═══════════════════════════════════════════════════════════
// 1. 单节点预制件：presentation 持久化 + Variant 继承链合并
// ═══════════════════════════════════════════════════════════

test("single-node prefab: presentation 持久化与 resolvePresentation 继承链合并", () => {
  const env = createEnv();
  try {
    const basePres: PrefabPresentationDefaults = {
      w: 320,
      h: 220,
      shape: "media",
      orientation: 0,
      accentColor: "#2563eb",
      surfaceColor: "#0f172a",
      borderRadius: 14,
      showPortLabels: true,
      aspectRatio: "16/9",
      cardSections: ["preview", "prompt", "ports", "status"],
    };

    const base = env.prefabs.save({
      id: "ws:media-base",
      name: "视觉创作基类",
      description: "带节点驱动外观的基类预制件",
      category: "agent",
      icon: "image",
      primitive: "worker",
      assetKind: "node",
      presentation: basePres,
      defaults: { label: "视觉创作", persona: "base-media" },
    });
    assert.equal(base.assetKind, "node");
    assert.deepEqual(base.presentation, basePres);

    env.prefabs.save({
      id: "ws:media-portrait",
      name: "竖版海报变体",
      description: "继承视觉创作基类并覆盖画幅与强调色",
      category: "agent",
      icon: "image",
      primitive: "worker",
      extendsPrefabId: "ws:media-base",
      presentation: {
        h: 360,
        accentColor: "#db2777",
        aspectRatio: "9/16",
      },
      defaults: { persona: "portrait-media" },
    });

    env.prefabs.save({
      id: "ws:media-portrait-compact",
      name: "竖版精简叶变体",
      description: "三层继承叶节点",
      category: "agent",
      icon: "image",
      primitive: "worker",
      extendsPrefabId: "ws:media-portrait",
      presentation: {
        shape: "card",
        showPortLabels: false,
        cardSections: ["preview", "status"],
      },
      defaults: { model: "gemini-2.5-pro" },
    });

    // 落盘重读后验证完整保真
    const reloaded = new PrefabRegistry({ workspaceDir: env.ws });
    reloaded.loadAll();

    const leafPres = reloaded.resolvePresentation("ws:media-portrait-compact");
    assert.deepEqual(leafPres, {
      w: 320,
      h: 360,
      shape: "card",
      orientation: 0,
      accentColor: "#db2777",
      surfaceColor: "#0f172a",
      borderRadius: 14,
      showPortLabels: false,
      aspectRatio: "9/16",
      cardSections: ["preview", "status"],
    });

    // 返回值深拷贝，外部修改不得污染注册表
    leafPres.cardSections?.push("mutated");
    assert.deepEqual(reloaded.resolvePresentation("ws:media-portrait-compact").cardSections, [
      "preview",
      "status",
    ]);

    // resolvePrefabAssetKind 缺省回退为 "node"
    assert.equal(resolvePrefabAssetKind(reloaded.get("builtin:engineer")!), "node");
    assert.equal(resolvePrefabAssetKind(reloaded.get("builtin:chamber")!), "chamber");
  } finally {
    env.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 2. Chamber 预制件：Unity 实例化 → 局部覆盖 → Diff → Apply → Revert → Unpack
// ═══════════════════════════════════════════════════════════

test("chamber prefab: Unity instantiate → override → diff → applyOverridesToPrefab → revert → unpack", async () => {
  const env = createEnv();
  try {
    const inlineV1 = makeChamberTopology("ch_review_v1", "strict-reviewer-v1");
    const layoutV1 = makeChamberLayout("ch_review_v1", 280);

    const chamberPrefab = env.prefabs.save({
      id: "ws:chamber-review",
      name: "代码复审室",
      description: "双工位内联芯片室预制件",
      category: "control",
      icon: "cpu",
      primitive: "subgraph",
      assetKind: "chamber",
      presentation: {
        w: 300,
        h: 180,
        accentColor: "#7c3aed",
        cardSections: ["ports", "metrics", "status"],
      },
      defaults: {
        label: "代码复审室",
        toolMode: "none",
        tools: [],
        subgraph: {
          mode: "chamber",
          targetGraphId: "ch_review_v1",
          inputMap: { __chamber_in__: "in" },
          outputMap: { __chamber_out__: "out" },
          inlineGraph: inlineV1,
          inlineLayout: layoutV1,
        },
      },
    });
    assert.equal(chamberPrefab.assetKind, "chamber");

    // Chamber 变体不显式填 assetKind，list({ assetKind: "chamber" }) 也能通过继承链识别
    env.prefabs.save({
      id: "ws:chamber-review-fast",
      name: "极速复审室变体",
      description: "继承自代码复审室",
      category: "control",
      icon: "cpu",
      primitive: "subgraph",
      extendsPrefabId: "ws:chamber-review",
      defaults: { label: "极速复审室" },
    });

    const chambers = env.prefabs.list({ assetKind: "chamber" }).map((p) => p.id);
    assert.ok(chambers.includes("builtin:chamber"));
    assert.ok(chambers.includes("ws:chamber-review"));
    assert.ok(chambers.includes("ws:chamber-review-fast"));

    // 1) 通过 GraphEditor.apply 实例化为关联 Chamber Prefab Instance
    const initRes = await env.editor.apply("main", {
      baseVersion: 0,
      idempotencyKey: "ch-init-1",
      ops: [
        { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
        { op: "instantiate_prefab", uid: "ch1", prefabId: "ws:chamber-review" },
        { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
        { op: "add_edge", edge: { id: "e1", from: "src", to: "ch1", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e2", from: "ch1", to: "snk", kind: "required", enabled: true } },
      ],
    });
    assert.equal(initRes.ok, true, JSON.stringify(initRes));
    const inst = env.editor.load("main")!.nodes.ch1;
    assert.equal(inst.prefabId, "ws:chamber-review");
    assert.equal(inst.syncedPrefabVersion, 1);
    assert.equal(inst.primitive, "subgraph");

    // 2) 仅局部覆盖 chamber 的 inlineGraph 与 inlineLayout（模拟用户双击钻入室编辑）
    const inlineV2 = makeChamberTopology("ch_review_v1", "strict-reviewer-v2-tuned");
    const layoutV2 = makeChamberLayout("ch_review_v1", 340);

    // 若局部 subgraph 与预制件一致，不产生假 diff
    const sameProbe: NodeInstanceDef = {
      ...inst,
      overrides: {
        subgraph: { inlineGraph: inlineV1, inlineLayout: layoutV1 } as unknown as NonNullable<
          NodeInstanceDef["overrides"]["subgraph"]
        >,
      },
    };
    assert.deepEqual(env.prefabs.diffOverrides(sameProbe), []);

    // 修改后产生精确 subgraph + label diff
    const editedInstance: NodeInstanceDef = {
      ...inst,
      overrides: {
        label: "代码复审室（加强版）",
        subgraph: { inlineGraph: inlineV2, inlineLayout: layoutV2 } as unknown as NonNullable<
          NodeInstanceDef["overrides"]["subgraph"]
        >,
      },
    };
    const diffs = env.prefabs.diffOverrides(editedInstance);
    assert.deepEqual(
      diffs.map((d) => d.field),
      ["label", "subgraph"],
    );

    // 3) Apply Overrides 推回 Chamber Prefab：合并更新 inlineGraph/inlineLayout，同时保留 mode/targetGraphId/inputMap/outputMap 与 assetKind/presentation
    const { updatedPrefab, updatedInstance } = env.prefabs.applyOverridesToPrefab(editedInstance, [
      "subgraph",
    ]);
    assert.equal(updatedPrefab.version, 2);
    assert.equal(updatedPrefab.assetKind, "chamber");
    assert.deepEqual(updatedPrefab.presentation, chamberPrefab.presentation);
    assert.equal(updatedPrefab.defaults.subgraph?.mode, "chamber");
    assert.equal(updatedPrefab.defaults.subgraph?.targetGraphId, "ch_review_v1");
    assert.deepEqual(updatedPrefab.defaults.subgraph?.inputMap, { __chamber_in__: "in" });
    assert.deepEqual(updatedPrefab.defaults.subgraph?.outputMap, { __chamber_out__: "out" });
    assert.equal(
      updatedPrefab.defaults.subgraph?.inlineGraph?.nodes.w1.overrides.persona,
      "strict-reviewer-v2-tuned",
    );
    assert.equal(updatedPrefab.defaults.subgraph?.inlineLayout?.nodes.w1.x, 340);
    assert.equal(updatedInstance.overrides.subgraph, undefined);
    assert.equal(updatedInstance.overrides.label, "代码复审室（加强版）");
    assert.equal(updatedInstance.syncedPrefabVersion, 2);

    // 落盘重读验证
    const reloaded = new PrefabRegistry({ workspaceDir: env.ws });
    reloaded.loadAll();
    const persisted = reloaded.get("ws:chamber-review")!;
    assert.equal(persisted.version, 2);
    assert.equal(persisted.assetKind, "chamber");
    assert.equal(
      persisted.defaults.subgraph?.inlineGraph?.nodes.w1.overrides.persona,
      "strict-reviewer-v2-tuned",
    );

    // 4) Revert Overrides
    const reverted = env.prefabs.revertOverrides(updatedInstance);
    assert.deepEqual(reverted.overrides, {});

    // 5) saveInstanceAsPrefab 保留 chamber assetKind 与 presentation
    const clonedStandalone = env.prefabs.saveInstanceAsPrefab(editedInstance, {
      id: "ws:chamber-standalone",
      name: "独立复审室",
      description: "由实例另存为独立室预制件",
    });
    assert.equal(clonedStandalone.assetKind, "chamber");
    assert.deepEqual(clonedStandalone.presentation, chamberPrefab.presentation);

    // 6) Unity Unpack Prefab（rebind_node_prefab with undefined / null / ""）
    const unpackRes = await env.editor.apply("main", {
      baseVersion: 1,
      idempotencyKey: "ch-unpack-1",
      ops: [{ op: "rebind_node_prefab", uid: "ch1", prefabId: undefined }],
    });
    assert.equal(unpackRes.ok, true, JSON.stringify(unpackRes));
    const unpacked = env.editor.load("main")!.nodes.ch1;
    assert.equal(unpacked.prefabId, undefined);
    assert.equal(unpacked.syncedPrefabVersion, undefined);
    assert.equal(unpacked.overrides.subgraph?.mode, "chamber");
    assert.equal(
      unpacked.overrides.subgraph?.inlineGraph?.nodes.w1.overrides.persona,
      "strict-reviewer-v2-tuned",
    );

    // 重新绑定后再分别用 null 与 "" 验证 Unpack
    const rebindBack = await env.editor.apply("main", {
      baseVersion: 2,
      idempotencyKey: "ch-rebind-back",
      ops: [{ op: "rebind_node_prefab", uid: "ch1", prefabId: "ws:chamber-review" }],
    });
    assert.equal(rebindBack.ok, true);
    assert.equal(env.editor.load("main")!.nodes.ch1.prefabId, "ws:chamber-review");

    const unpackNull = await env.editor.apply("main", {
      baseVersion: 3,
      idempotencyKey: "ch-unpack-null",
      ops: [{ op: "rebind_node_prefab", uid: "ch1", prefabId: null as unknown as undefined }],
    });
    assert.equal(unpackNull.ok, true);
    assert.equal(env.editor.load("main")!.nodes.ch1.prefabId, undefined);
    assert.equal(env.editor.load("main")!.nodes.ch1.overrides.subgraph?.mode, "chamber");

    await env.editor.apply("main", {
      baseVersion: 4,
      idempotencyKey: "ch-rebind-back-2",
      ops: [{ op: "rebind_node_prefab", uid: "ch1", prefabId: "ws:chamber-review" }],
    });
    const unpackEmpty = await env.editor.apply("main", {
      baseVersion: 5,
      idempotencyKey: "ch-unpack-empty",
      ops: [{ op: "rebind_node_prefab", uid: "ch1", prefabId: "" }],
    });
    assert.equal(unpackEmpty.ok, true);
    assert.equal(env.editor.load("main")!.nodes.ch1.prefabId, undefined);
  } finally {
    env.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 3. Node Pack（多节点模板包）：保存/加载/筛选 + 禁止单节点实例化与重绑
// ═══════════════════════════════════════════════════════════

test("node pack: save/load/list/withOverlay 持久化与 GraphEditor 拒绝单节点 instantiate/rebind", async () => {
  const env = createEnv();
  try {
    const packPayload: PrefabPackDef = {
      nodes: [
        {
          localId: "plan",
          prefabId: "builtin:planner",
          primitive: "worker",
          overrides: { label: "方案规划" },
          layout: { x: 0, y: 0, w: 260, h: 140 },
        },
        {
          localId: "impl",
          prefabId: "builtin:engineer",
          primitive: "worker",
          overrides: { label: "实现工位" },
          layout: { x: 320, y: 0, w: 280, h: 160, accentColor: "#059669" },
        },
        {
          localId: "qa",
          prefabId: "builtin:inspector",
          primitive: "judge",
          overrides: { label: "验收裁判" },
          layout: { x: 660, y: 0, w: 260, h: 160 },
        },
      ],
      edges: [
        { fromLocalId: "plan", toLocalId: "impl", kind: "required", label: "spec" },
        { fromLocalId: "impl", toLocalId: "qa", kind: "required" },
        { fromLocalId: "qa", toLocalId: "impl", kind: "reject", label: "返工" },
      ],
    };

    const saved = env.prefabs.save({
      id: "ws:pack-dev-loop",
      name: "研发闭环三件套",
      description: "规划→开发→验收返工的多节点模板包",
      category: "custom",
      icon: "layers",
      primitive: "subgraph",
      assetKind: "pack",
      presentation: { accentColor: "#f59e0b", cardSections: ["metrics"] },
      pack: packPayload,
      defaults: { label: "研发闭环三件套" },
    });
    assert.equal(saved.assetKind, "pack");
    assert.deepEqual(saved.pack, packPayload);

    // 落盘重读 + 按 assetKind 筛选
    const reloaded = new PrefabRegistry({ workspaceDir: env.ws });
    reloaded.loadAll();
    const packs = reloaded.list({ assetKind: "pack" });
    assert.deepEqual(
      packs.map((p) => p.id),
      ["ws:pack-dev-loop"],
    );
    assert.deepEqual(reloaded.get("ws:pack-dev-loop")?.pack, packPayload);

    // withOverlay 完整保留 assetKind / presentation / pack / archived
    const overlay = env.prefabs.withOverlay([
      {
        id: "ws:pack-overlay",
        name: "预演模板包",
        description: "内存预演",
        category: "custom",
        icon: "layers",
        primitive: "subgraph",
        version: 1,
        assetKind: "pack",
        presentation: { accentColor: "#0ea5e9" },
        pack: packPayload,
        defaults: { label: "预演模板包" },
      },
    ]);
    assert.equal(overlay.get("ws:pack-overlay")?.assetKind, "pack");
    assert.equal(overlay.get("ws:pack-overlay")?.presentation?.accentColor, "#0ea5e9");
    assert.equal(overlay.get("ws:pack-overlay")?.pack?.nodes.length, 3);

    // GraphEditor.apply 禁止将 pack 作为单节点 instantiate_prefab
    const instRes = await env.editor.apply("g-pack", {
      baseVersion: 0,
      idempotencyKey: "pack-inst-1",
      ops: [{ op: "instantiate_prefab", uid: "p1", prefabId: "ws:pack-dev-loop" }],
    });
    assert.equal(instRes.ok, false);
    if (!instRes.ok && instRes.code === 422) {
      assert.ok(
        instRes.diagnostics.some((d) => d.code === "E_instantiate_pack_not_allowed"),
        JSON.stringify(instRes.diagnostics),
      );
    } else {
      assert.fail("期望 422 E_instantiate_pack_not_allowed");
    }

    // GraphEditor.apply 禁止将普通节点 rebind_node_prefab 到 pack
    const setupRes = await env.editor.apply("g-pack", {
      baseVersion: 0,
      idempotencyKey: "pack-setup",
      ops: [{ op: "instantiate_prefab", uid: "sub1", prefabId: "builtin:chamber" }],
    });
    assert.equal(setupRes.ok, true);
    const rebindRes = await env.editor.apply("g-pack", {
      baseVersion: 1,
      idempotencyKey: "pack-rebind",
      ops: [{ op: "rebind_node_prefab", uid: "sub1", prefabId: "ws:pack-dev-loop" }],
    });
    assert.equal(rebindRes.ok, false);
    if (!rebindRes.ok && rebindRes.code === 422) {
      assert.ok(rebindRes.diagnostics.some((d) => d.code === "E_rebind_pack_not_allowed"));
    } else {
      assert.fail("期望 422 E_rebind_pack_not_allowed");
    }
  } finally {
    env.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// 4. Soft-Archive 软归档过滤与恢复 + 字段校验
// ═══════════════════════════════════════════════════════════

test("soft-archive: archived=true 默认从 list 隐藏，includeArchived=true 可见，支持恢复", () => {
  const env = createEnv();
  try {
    const def = env.prefabs.save({
      id: "ws:temp-worker",
      name: "临时工位",
      description: "准备软删除的预制件",
      category: "agent",
      icon: "box",
      primitive: "worker",
      defaults: { persona: "temp" },
    });
    assert.ok(env.prefabs.list().some((p) => p.id === "ws:temp-worker"));

    // 通过既有 save 写 archived: true 实现软删除（不新增 RPC）
    const archived = env.prefabs.save({ ...def, archived: true });
    assert.equal(archived.archived, true);
    assert.equal(archived.version, 2);

    // 落盘重读验证过滤行为
    const reloaded = new PrefabRegistry({ workspaceDir: env.ws });
    reloaded.loadAll();
    assert.equal(
      reloaded.list().some((p) => p.id === "ws:temp-worker"),
      false,
      "默认 list 应隐藏 archived=true 预制件",
    );
    assert.equal(
      reloaded.list({ includeArchived: true }).some((p) => p.id === "ws:temp-worker"),
      true,
      "includeArchived=true 应包含已归档预制件",
    );
    assert.equal(reloaded.get("ws:temp-worker")?.archived, true, "get 仍可读取已归档预制件");

    // 恢复 archived: false
    reloaded.save({ ...reloaded.get("ws:temp-worker")!, archived: false });
    assert.equal(
      reloaded.list().some((p) => p.id === "ws:temp-worker"),
      true,
    );
  } finally {
    env.cleanup();
  }
});

test("save 与 normalizePrefab 校验非法 assetKind / presentation / pack / archived", () => {
  const env = createEnv();
  try {
    const base = {
      id: "ws:bad-test",
      name: "校验测试",
      description: "d",
      category: "custom" as const,
      icon: "box",
      primitive: "worker" as const,
      defaults: {},
    };

    assert.throws(
      () => env.prefabs.save({ ...base, assetKind: "invalid" as unknown as "node" }),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_prefab",
    );
    assert.throws(
      () => env.prefabs.save({ ...base, presentation: ["bad"] as unknown as PrefabPresentationDefaults }),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_prefab",
    );
    assert.throws(
      () => env.prefabs.save({ ...base, pack: { nodes: "not-array", edges: [] } as unknown as PrefabPackDef }),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_prefab",
    );
    assert.throws(
      () => env.prefabs.save({ ...base, archived: "yes" as unknown as boolean }),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_prefab",
    );

    // 磁盘损坏字段在 loadAll / normalizePrefab 阶段 fail-loud
    const prefabsDir = join(env.ws, ".calcite", "prefabs");
    mkdirSync(prefabsDir, { recursive: true });
    writeFileSync(
      join(prefabsDir, "ws__corrupt-pack.prefab.json"),
      JSON.stringify({
        ...base,
        id: "ws:corrupt-pack",
        version: 1,
        assetKind: "pack",
        pack: { nodes: [] }, // 缺少 edges 数组
      }),
      "utf8",
    );
    const badLoader = new PrefabRegistry({ workspaceDir: env.ws });
    assert.throws(
      () => badLoader.loadAll(),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_prefab",
    );
  } finally {
    env.cleanup();
  }
});
