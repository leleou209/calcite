/** @calcite/prefab 单元测试：内置件 / 继承链 / 合成不变量 / Override 全生命周期。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArchiveCorruptError,
  LEGACY_NODE_KIND_MAPPING,
  PrefabError,
  type GraphTopologyDef,
  type NodeInstanceDef,
  type NodePrefabDef,
} from "@calcite/contract";
import { BUILTIN_PREFABS, PrefabRegistry } from "@calcite/prefab";

function tempWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "calcite-prefab-test-"));
}

function withWorkspace(fn: (workspaceDir: string, registry: PrefabRegistry) => void): void {
  const workspaceDir = tempWorkspace();
  try {
    const registry = new PrefabRegistry({ workspaceDir });
    registry.loadAll();
    fn(workspaceDir, registry);
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}

function instance(
  uid: string,
  primitive: NodeInstanceDef["primitive"],
  extra: Partial<NodeInstanceDef> = {},
): NodeInstanceDef {
  return {
    uid,
    primitive,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

function prefabDef(
  id: string,
  overrides: Partial<NodePrefabDef> = {},
): Omit<NodePrefabDef, "version"> & { version?: number } {
  return {
    id,
    name: id,
    description: "测试预制件",
    category: "agent",
    icon: "box",
    primitive: "worker",
    defaults: { persona: "base", tools: ["read"] },
    ...overrides,
  };
}

function graphWithNodes(id: string, nodes: NodeInstanceDef[]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: {},
  };
}

// ═══════════════════════════════════════════════════════════
// 内置件
// ═══════════════════════════════════════════════════════════

test("内置件：75 个且全部冻结，与迁移映射一致（含 Codex / Claude Code / Pi CLI 外置引擎与 0-LLM MCP 工具节点）", () => {
  withWorkspace((_ws, registry) => {
    const list = registry.list();
    // 含 W7-1..W30 / Phase 2 / 外置 CLI 三兄弟（agent-codex / agent-claude / agent-pi）/ mcp-tool-node 共 75 个内置件。
    assert.equal(list.length, 75);
    assert.equal(new Set(list.map((def) => def.id)).size, 75);
    for (const def of BUILTIN_PREFABS) {
      assert.equal(registry.get(def.id)?.id, def.id);
      assert.ok(Object.isFrozen(def), `${def.id} 应冻结`);
      assert.ok(Object.isFrozen(def.defaults), `${def.id}.defaults 应冻结`);
      assert.ok(def.annotation && Object.isFrozen(def.annotation), `${def.id}.annotation 应冻结`);
      assert.ok(typeof def.aiPrompt === "string" && def.aiPrompt.trim().length > 0, `${def.id}.aiPrompt 不能为空`);
    }
    for (const mapping of Object.values(LEGACY_NODE_KIND_MAPPING)) {
      assert.ok(registry.get(mapping.prefabId), `迁移映射指向的 ${mapping.prefabId} 必须存在`);
    }
    assert.ok(registry.get("builtin:agent"));
    assert.ok(registry.get("builtin:source-web"));
    assert.ok(registry.get("builtin:browser-operator"));
    assert.ok(registry.get("builtin:desktop-operator"));
  });
});

test("list：按 primitive / category / query 过滤且按 id 排序", () => {
  withWorkspace((_ws, registry) => {
    const judges = registry.list({ primitive: "judge" });
    assert.deepEqual(
      judges.map((def) => def.id),
      ["builtin:inspector", "builtin:judge-compare", "builtin:router"],
    );
    const boundaries = registry.list({ category: "boundary" });
    assert.deepEqual(
      boundaries.map((def) => def.id),
      [
        "builtin:album",
        "builtin:collab-table",
        "builtin:document-basket",
        "builtin:folder",
        "builtin:knowledge-cabinet",
        "builtin:knowledge-dir",
        "builtin:knowledge-library",
        "builtin:knowledge-memory",
        "builtin:knowledge-rag",
        "builtin:output-basket",
        "builtin:resource-shelf",
        "builtin:sink-artifact",
        "builtin:sink-preview",
        "builtin:source-audio",
        "builtin:source-board",
        "builtin:source-document",
        "builtin:source-media",
        "builtin:source-task",
        "builtin:source-text",
        "builtin:source-video",
        "builtin:source-web",
        "builtin:trigger-file-watch",
        "builtin:trigger-schedule",
        "builtin:trigger-webhook",
      ],
    );
    const found = registry.list({ query: "工程师" });
    assert.deepEqual(found.map((def) => def.id), ["builtin:engineer"]);
    assert.deepEqual(registry.list({ query: "不存在的关键词" }), []);
  });
});

// ═══════════════════════════════════════════════════════════
// resolveInstance 合成与不变量
// ═══════════════════════════════════════════════════════════

test("resolveInstance：readonly 强剥离写工具", () => {
  withWorkspace((_ws, registry) => {
    const reader = instance("r", "worker", {
      prefabId: "builtin:reader",
      overrides: { tools: ["read", "write", "edit", "bash", "spawn_agent", "blackboard_write", "grep"] },
    });
    const config = registry.resolveInstance(reader);
    assert.deepEqual(config.tools, ["read", "grep"]);
    assert.equal(config.toolMode, "readonly");
  });
});

test("resolveInstance：source / sink 强制 none、空工具、不拍快照", () => {
  withWorkspace((_ws, registry) => {
    const source = instance("s", "source", {
      prefabId: "builtin:source-task",
      overrides: { toolMode: "readwrite", tools: ["bash"], snapshotBeforeRun: true },
    });
    const config = registry.resolveInstance(source);
    assert.equal(config.toolMode, "none");
    assert.deepEqual(config.tools, []);
    assert.equal(config.snapshotBeforeRun, false);

    const sink = instance("k", "sink", {
      prefabId: "builtin:sink-artifact",
      overrides: { toolMode: "readwrite", tools: ["write"] },
    });
    assert.equal(registry.resolveInstance(sink).toolMode, "none");
  });
});

test("resolveInstance：snapshotBeforeRun 智能默认（worker+readwrite=true，其余 false）", () => {
  withWorkspace((_ws, registry) => {
    const engineer = instance("e", "worker", { prefabId: "builtin:engineer" });
    assert.equal(registry.resolveInstance(engineer).snapshotBeforeRun, true);

    const reader = instance("r", "worker", { prefabId: "builtin:reader" });
    assert.equal(registry.resolveInstance(reader).snapshotBeforeRun, false);

    const plainWorker = instance("w", "worker");
    assert.equal(registry.resolveInstance(plainWorker).snapshotBeforeRun, true);

    const customReadonly = instance("c", "worker", { overrides: { toolMode: "readonly" } });
    assert.equal(registry.resolveInstance(customReadonly).snapshotBeforeRun, false);

    const explicitOff = instance("x", "worker", { overrides: { snapshotBeforeRun: false } });
    assert.equal(registry.resolveInstance(explicitOff).snapshotBeforeRun, false);

    // G1/C5 防回归：builtin:agent 预制件默认 snapshotBeforeRun:true 不得压过用户 readonly 降级。
    const agentDefault = instance("a1", "worker", { prefabId: "builtin:agent" });
    assert.equal(registry.resolveInstance(agentDefault).snapshotBeforeRun, true);
    const agentReadonly = instance("a2", "worker", {
      prefabId: "builtin:agent",
      overrides: { toolMode: "readonly" },
    });
    assert.equal(
      registry.resolveInstance(agentReadonly).snapshotBeforeRun,
      false,
      "只读 Agent（0 写工具）绝不拍运行前快照",
    );
    const agentReadwrite = instance("a3", "worker", {
      prefabId: "builtin:agent",
      overrides: { toolMode: "readwrite" },
    });
    assert.equal(registry.resolveInstance(agentReadwrite).snapshotBeforeRun, true);
    const readonlyForceOn = instance("a4", "worker", {
      overrides: { toolMode: "readonly", snapshotBeforeRun: true },
    });
    assert.equal(
      registry.resolveInstance(readonlyForceOn).snapshotBeforeRun,
      false,
      "readonly 是硬不变量，即使显式 snapshotBeforeRun:true 也强收为 false",
    );
  });
});

// ═══════════════════════════════════════════════════════════
// 保存 / 继承链
// ═══════════════════════════════════════════════════════════

test("save / resolveChain：Variant 继承与默认值合成顺序", () => {
  withWorkspace((workspaceDir, registry) => {
    registry.save(
      prefabDef("ws:base", {
        defaults: { persona: "base", tools: ["read"], outputContract: { mode: "text" } },
      }),
    );
    const variant = registry.save(
      prefabDef("ws:variant", {
        extendsPrefabId: "ws:base",
        defaults: { persona: "variant", tools: ["grep"] },
      }),
    );
    assert.equal(variant.version, 1);

    const chain = registry.resolveChain("ws:variant");
    assert.deepEqual(
      chain.map((def) => def.id),
      ["ws:base", "ws:variant"],
    );

    const config = registry.resolveInstance(
      instance("n", "worker", {
        prefabId: "ws:variant",
        overrides: { model: "claude-opus-5", outputContract: { mode: "text", toolName: "x" } },
      }),
    );
    assert.equal(config.persona, "variant");
    assert.deepEqual(config.tools, ["grep"]);
    assert.equal(config.model, "claude-opus-5");
    assert.equal(config.outputContract.mode, "text", "嵌套块浅合并保留父级键");
    assert.equal(config.outputContract.toolName, "x");

    // 重复 save 自动 bump 版本，并原子落盘（文件名对 Windows 安全编码）。
    const bumped = registry.save(prefabDef("ws:base", { defaults: { persona: "base2" } }));
    assert.equal(bumped.version, 2);
    const files = readdirSync(join(workspaceDir, ".calcite", "prefabs"));
    assert.ok(files.includes("ws__base.prefab.json"));
  });
});

test("P0-03 Windows ADS：ws:eng-rust 落盘为安全文件名并可被 loadAll 读回", () => {
  const workspaceDir = tempWorkspace();
  try {
    const registry = new PrefabRegistry({ workspaceDir });
    registry.loadAll();
    registry.save(prefabDef("ws:eng-rust", { defaults: { persona: "rust" } }));

    const prefabsDir = join(workspaceDir, ".calcite", "prefabs");
    const files = readdirSync(prefabsDir);
    assert.deepEqual(files, ["ws__eng-rust.prefab.json"]);
    assert.ok(!files.includes("ws"), "绝不能产生零字节 ADS 宿主文件 ws");

    const reloaded = new PrefabRegistry({ workspaceDir });
    reloaded.loadAll();
    assert.equal(reloaded.get("ws:eng-rust")?.defaults.persona, "rust");
    assert.equal(reloaded.list({ query: "eng-rust" }).length, 1);
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("save：禁止覆写 builtin / 非法前缀 / 父级缺失 / primitive 错配", () => {
  withWorkspace((_ws, registry) => {
    assert.throws(
      () => registry.save(prefabDef("builtin:engineer")),
      (err: unknown) =>
        err instanceof PrefabError && err.data?.reason === "cannot_modify_builtin",
    );
    assert.throws(
      () => registry.save(prefabDef("eng-nopfx")),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_prefab_id",
    );
    assert.throws(
      () => registry.save(prefabDef("ws:orphan", { extendsPrefabId: "ws:missing" })),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "prefab_not_found",
    );
    registry.save(prefabDef("ws:workerbase"));
    assert.throws(
      () =>
        registry.save(
          prefabDef("ws:bad-variant", { extendsPrefabId: "ws:workerbase", primitive: "judge" }),
        ),
      (err: unknown) =>
        err instanceof PrefabError && err.data?.reason === "prefab_primitive_mismatch",
    );
  });
});

test("resolveChain：继承环检测并回滚未落盘的 prefab", () => {
  withWorkspace((_ws, registry) => {
    registry.save(prefabDef("ws:a"));
    registry.save(prefabDef("ws:b", { extendsPrefabId: "ws:a" }));
    assert.throws(
      () => registry.save(prefabDef("ws:a", { extendsPrefabId: "ws:b" })),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "prefab_cycle",
    );
    // 失败的写入必须回滚，A 仍可解析。
    assert.deepEqual(
      registry.resolveChain("ws:a").map((def) => def.id),
      ["ws:a"],
    );
  });
});

test("loadAll：损坏 JSON / 悬空父级 fail-loud", () => {
  const workspaceDir = tempWorkspace();
  try {
    const prefabsDir = join(workspaceDir, ".calcite", "prefabs");
    mkdirSync(prefabsDir, { recursive: true });
    writeFileSync(join(prefabsDir, "broken.prefab.json"), "{ not json", "utf8");
    const registry = new PrefabRegistry({ workspaceDir });
    assert.throws(() => registry.loadAll(), ArchiveCorruptError);

    writeFileSync(
      join(prefabsDir, "broken.prefab.json"),
      JSON.stringify({ ...prefabDef("ws:x"), version: 1 }),
      "utf8",
    );
    writeFileSync(
      join(prefabsDir, "dangling.prefab.json"),
      JSON.stringify({ ...prefabDef("ws:y", { extendsPrefabId: "ws:nope" }), version: 1 }),
      "utf8",
    );
    assert.throws(
      () => registry.loadAll(),
      (err: unknown) => err instanceof PrefabError && err.data?.reason === "prefab_not_found",
    );
  } finally {
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════
// diffOverrides / Apply / Revert
// ═══════════════════════════════════════════════════════════

test("diffOverrides：精确字段差异与来源层级，改回原值不产生假差异", () => {
  withWorkspace((_ws, registry) => {
    registry.save(prefabDef("ws:base", { defaults: { persona: "base", tools: ["read"] } }));
    registry.save(
      prefabDef("ws:variant", {
        extendsPrefabId: "ws:base",
        defaults: { tools: ["grep"] },
      }),
    );
    const target = instance("n1", "worker", {
      prefabId: "ws:variant",
      overrides: { persona: "custom", tools: ["grep"], model: "m" },
    });
    const diffs = registry.diffOverrides(target);
    assert.deepEqual(
      diffs.map((diff) => diff.field),
      ["model", "persona"],
    );
    const persona = diffs.find((diff) => diff.field === "persona")!;
    assert.equal(persona.prefabValue, "base");
    assert.equal(persona.instanceValue, "custom");
    assert.equal(persona.inheritedFromPrefabId, "ws:base");
    const model = diffs.find((diff) => diff.field === "model")!;
    assert.equal(model.inheritedFromPrefabId, "ws:base");

    const noDiff = instance("n2", "worker", {
      prefabId: "ws:variant",
      overrides: { persona: "base", tools: ["grep"] },
    });
    assert.deepEqual(registry.diffOverrides(noDiff), []);

    assert.deepEqual(registry.diffOverrides(instance("n3", "worker")), []);
  });
});

test("previewApplyImpact：跨图影响面和已覆盖标记；builtin 拒绝", () => {
  withWorkspace((_ws, registry) => {
    registry.save(prefabDef("ws:base", { defaults: { persona: "base" } }));
    registry.save(prefabDef("ws:child", { extendsPrefabId: "ws:base", defaults: { model: "x" } }));
    const target = instance("n0", "worker", { prefabId: "ws:base" });

    const graphs: GraphTopologyDef[] = [
      graphWithNodes("g1", [
        instance("a", "worker", { prefabId: "ws:base" }),
        instance("b", "worker", { prefabId: "ws:child", overrides: { persona: "own" } }),
        instance("c", "worker", { prefabId: "builtin:engineer" }),
        instance("d", "worker", { prefabId: "ws:base", lifecycle: "archived" }),
      ]),
      graphWithNodes("g2", [instance("e", "worker", { prefabId: "ws:child" })]),
    ];

    const impact = registry.previewApplyImpact(target, ["persona"], graphs);
    assert.deepEqual(
      impact.map((item) => `${item.graphId}:${item.nodeUid}:${item.overriddenByInstance}`),
      ["g1:a:false", "g1:b:true", "g2:e:false"],
    );

    assert.throws(
      () =>
        registry.previewApplyImpact(
          instance("x", "worker", { prefabId: "builtin:engineer" }),
          ["persona"],
          graphs,
        ),
      (err: unknown) =>
        err instanceof PrefabError && err.data?.reason === "cannot_modify_builtin",
    );
  });
});

test("applyOverridesToPrefab：prefab 升级、实例清理、落盘持久化；builtin 拒绝", () => {
  withWorkspace((workspaceDir, registry) => {
    registry.save(prefabDef("ws:base", { defaults: { persona: "base", tools: ["read"] } }));
    const node = instance("n1", "worker", {
      prefabId: "ws:base",
      overrides: { persona: "调教后", model: "m" },
    });

    const { updatedPrefab, updatedInstance } = registry.applyOverridesToPrefab(node, [
      "persona",
      "model",
    ]);
    assert.equal(updatedPrefab.version, 2);
    assert.equal(updatedPrefab.defaults.persona, "调教后");
    assert.equal(updatedPrefab.defaults.model, "m");
    assert.deepEqual(updatedInstance.overrides, {});
    assert.equal(updatedInstance.syncedPrefabVersion, 2);

    const reloaded = new PrefabRegistry({ workspaceDir });
    reloaded.loadAll();
    assert.equal(reloaded.get("ws:base")?.version, 2);
    assert.equal(reloaded.get("ws:base")?.defaults.persona, "调教后");

    assert.throws(
      () =>
        registry.applyOverridesToPrefab(
          instance("x", "worker", { prefabId: "builtin:engineer", overrides: { persona: "p" } }),
          ["persona"],
        ),
      (err: unknown) =>
        err instanceof PrefabError && err.data?.reason === "cannot_modify_builtin",
    );
  });
});

test("revertOverrides：按字段 / 全部还原", () => {
  withWorkspace((_ws, registry) => {
    const node = instance("n", "worker", {
      prefabId: "builtin:engineer",
      overrides: { persona: "a", model: "b", tools: ["read"] },
    });
    const one = registry.revertOverrides(node, ["persona"]);
    assert.deepEqual(one.overrides, { model: "b", tools: ["read"] });
    assert.equal(node.overrides.persona, "a", "不得修改原实例");
    const all = registry.revertOverrides(node);
    assert.deepEqual(all.overrides, {});
  });
});

test("saveInstanceAsPrefab：Variant 只存增量，独立件存完整配置", () => {
  withWorkspace((_ws, registry) => {
    registry.save(prefabDef("ws:base", { defaults: { persona: "base", tools: ["read"] } }));
    const node = instance("n", "worker", {
      prefabId: "ws:base",
      overrides: { persona: "tuned" },
    });

    const variant = registry.saveInstanceAsPrefab(node, {
      id: "ws:tuned-variant",
      name: "调教变体",
      description: "从实例另存",
      asVariant: true,
    });
    assert.equal(variant.extendsPrefabId, "ws:base");
    assert.deepEqual(variant.defaults, { persona: "tuned" });

    const standalone = registry.saveInstanceAsPrefab(node, {
      id: "ws:standalone",
      name: "独立件",
      description: "完整配置",
    });
    assert.equal(standalone.extendsPrefabId, undefined);
    assert.equal(standalone.defaults.persona, "tuned");
    assert.deepEqual(standalone.defaults.tools, ["read"]);
    assert.equal(standalone.defaults.toolMode, "readwrite");

    assert.throws(
      () =>
        registry.saveInstanceAsPrefab(node, {
          id: "ws:tuned-variant",
          name: "重复",
          description: "重复 id",
          asVariant: true,
        }),
      (err: unknown) =>
        err instanceof PrefabError && err.data?.reason === "prefab_already_exists",
    );
  });
});
