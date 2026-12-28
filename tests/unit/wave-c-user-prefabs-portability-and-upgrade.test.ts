/**
 * Wave C (RT-5) 综合单元测试：
 * 1. `user:*` 跨项目用户预制件/芯片库：`builtin:* < user:* < ws:*` 优先级、持久化落盘与跨工作区重载、跨作用域继承约束；
 * 2. `.calcite.json` 便携导出包声明式 `dependencies` 清单（覆盖顶层节点 + 嵌套室节点 + `user:*` 预制件）与 `inspectPortableImportDependencies` 预检；
 * 3. `planPrefabUsagesUpgrade` / `applyPrefabUsagesUpgrade` 批量预制件用法升级（Dry-Run、嵌套室节点、保留显式 overrides、新继承默认子键与幂等性）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  PrefabError,
  type GraphTopologyDef,
  type NodeInstanceDef,
  type NodePrefabDef,
} from "@calcite/contract";
import { PrefabRegistry } from "@calcite/prefab";
import {
  applyPrefabUsagesUpgrade,
  GraphPackageStore,
  planPrefabUsagesUpgrade,
} from "@calcite/graph";
import { WorkspaceCatalog } from "@calcite/store";
import {
  exportGraph,
  extractPortableDependencies,
  inspectPortableImportDependencies,
  type RunControllerHost,
} from "../../apps/daemon/src/modules/runs/index.ts";

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
}

function makeNode(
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

function makePrefabInput(
  id: string,
  overrides: Partial<NodePrefabDef> = {},
): Omit<NodePrefabDef, "version"> & { version?: number } {
  return {
    id,
    name: id,
    description: `Prefab ${id}`,
    category: "agent",
    icon: "box",
    primitive: "worker",
    defaults: { persona: `persona-${id}`, tools: ["read"] },
    ...overrides,
  };
}

function makeGraph(id: string, name: string, nodes: NodeInstanceDef[]): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((n) => [n.uid, n])),
    edges: {},
  };
}

describe("RT-5 · Cross-Project User Prefab Library (user:*)", () => {
  it("persists user:* prefabs/chambers to userLibraryDir, reloads across workspaces, and enforces builtin < user < ws precedence", async () => {
    await withTempDir("calcite-rt5-user-lib-", async (root) => {
      const userLibDir = join(root, "user-prefabs");
      const wsA = join(root, "workspace-a");
      const wsB = join(root, "workspace-b");

      // 默认用户库路径与 ~/.calcite/agent/* 物理隔离
      const defaultDir = PrefabRegistry.resolveDefaultUserPrefabDir(root);
      assert.equal(defaultDir, join(root, ".calcite", "user-prefabs"));
      assert.equal(defaultDir.includes("agent"), false);

      const regA = new PrefabRegistry({ workspaceDir: wsA, userLibraryDir: userLibDir });
      regA.loadAll();

      // 注册跨项目用户预制件（继承 builtin:reader）与用户芯片预制件
      const savedReviewer = regA.registerUserPrefab(
        makePrefabInput("user:reviewer", {
          extendsPrefabId: "builtin:reader",
          defaults: { persona: "跨项目代码审校专家", tools: ["read", "grep", "write"] },
        }),
      );
      assert.equal(savedReviewer.version, 1);
      assert.equal(regA.getScope("user:reviewer"), "user");

      const savedChamber = regA.registerUserPrefab(
        makePrefabInput("user:qa-chamber", {
          primitive: "subgraph",
          category: "custom",
          assetKind: "chamber",
          defaults: {
            label: "跨项目质检芯片",
            subgraph: {
              mode: "chamber",
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              inlineGraph: makeGraph("__ch", "QA Chamber", []),
            },
          },
        }),
      );
      assert.equal(savedChamber.assetKind, "chamber");

      // 验证 NTFS-ADS 安全落盘文件名
      const diskFiles = readdirSync(userLibDir).sort();
      assert.deepEqual(diskFiles, ["user__qa-chamber.prefab.json", "user__reviewer.prefab.json"]);

      // 切换到完全独立的工作区 B，通过 loadUserPrefabs 加载同一用户库
      const regB = new PrefabRegistry({ workspaceDir: wsB });
      regB.loadAll();
      assert.equal(regB.listUserPrefabs().length, 0);

      const loaded = regB.loadUserPrefabs(userLibDir);
      assert.deepEqual(
        loaded.map((p) => p.id),
        ["user:qa-chamber", "user:reviewer"],
      );
      assert.equal(regB.get("user:reviewer")?.defaults.persona, "跨项目代码审校专家");

      // 验证跨作用域继承：ws:team-reviewer -> user:reviewer -> builtin:reader（且 readonly 强剥离 write 工具）
      regB.save(
        makePrefabInput("ws:team-reviewer", {
          extendsPrefabId: "user:reviewer",
          defaults: { maxTokens: 4096 },
        }),
      );
      const resolved = regB.resolveInstance(makeNode("n1", "worker", { prefabId: "ws:team-reviewer" }));
      assert.equal(resolved.persona, "跨项目代码审校专家");
      assert.equal(resolved.maxTokens, 4096);
      assert.equal(resolved.toolMode, "readonly");
      assert.equal(resolved.tools.includes("write"), false, "readonly invariant must strip write tool across user:* chain");

      // 验证严格优先级：builtin:* < user:* < ws:*
      assert.equal(regB.resolveScoped("engineer")?.scope, "builtin");
      assert.equal(regB.resolveScoped("engineer")?.prefab.id, "builtin:engineer");

      regB.registerUserPrefab(
        makePrefabInput("user:engineer", {
          defaults: { persona: "user-scoped-engineer" },
        }),
      );
      assert.equal(regB.resolveScoped("engineer")?.scope, "user");
      assert.equal(regB.resolveScoped("engineer")?.prefab.id, "user:engineer");
      assert.equal(
        regB.resolveScoped("builtin:engineer", { preferHigherScope: true })?.prefab.id,
        "user:engineer",
      );

      regB.save(
        makePrefabInput("ws:engineer", {
          defaults: { persona: "workspace-scoped-engineer" },
        }),
      );
      assert.equal(regB.resolveScoped("engineer")?.scope, "workspace");
      assert.equal(regB.resolveScoped("engineer")?.prefab.id, "ws:engineer");
      assert.equal(
        regB.resolveScoped("user:engineer", { preferHigherScope: true })?.prefab.id,
        "ws:engineer",
      );
      // 显式精确 ID 读取仍精确命中对应作用域
      assert.equal(regB.get("user:engineer")?.defaults.persona, "user-scoped-engineer");
      assert.equal(regB.get("ws:engineer")?.defaults.persona, "workspace-scoped-engineer");

      // 跨项目边界守卫：user:* 禁止继承工作区私有 ws:*
      assert.throws(
        () =>
          regB.registerUserPrefab(
            makePrefabInput("user:bad-parent", { extendsPrefabId: "ws:engineer" }),
          ),
        (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_user_prefab_parent",
      );
      assert.throws(
        () => regB.registerUserPrefab(makePrefabInput("ws:wrong-method")),
        (err: unknown) => err instanceof PrefabError && err.data?.reason === "invalid_prefab_id",
      );
      assert.throws(
        () => regB.registerUserPrefab(makePrefabInput("builtin:engineer")),
        (err: unknown) => err instanceof PrefabError && err.data?.reason === "cannot_modify_builtin",
      );

      // 删除 user:* 同时清理内存与磁盘文件
      assert.equal(regB.removeUserPrefab("user:qa-chamber"), true);
      assert.equal(regB.removeUserPrefab("user:qa-chamber"), false);
      assert.equal(regB.get("user:qa-chamber"), undefined);
      assert.equal(existsSync(join(userLibDir, "user__qa-chamber.prefab.json")), false);
    });
  });
});

describe("RT-5 · Portable .calcite.json Dependency Manifests & Preflight", () => {
  it("embeds full top-level + nested-chamber + user-prefab dependencies in exportGraph and inspects missing capabilities", async () => {
    await withTempDir("calcite-rt5-portability-", async (root) => {
      const wsDir = join(root, "ws");
      const userLibDir = join(root, "user-lib");
      const catalog = new WorkspaceCatalog(wsDir);
      const packageStore = new GraphPackageStore(wsDir);
      const prefabs = new PrefabRegistry({ workspaceDir: wsDir, userLibraryDir: userLibDir });
      prefabs.loadAll();

      prefabs.registerUserPrefab(
        makePrefabInput("user:mcp-reviewer", {
          defaults: {
            persona: "审校专家",
            mcpServers: ["user-prefab-mcp"],
          },
        }),
      );

      const innerChamberGraph = makeGraph("__ch_inner", "Inner Chamber", [
        makeNode("inner_tts", "worker", {
          prefabId: "builtin:media-audio",
          overrides: {
            mediaGen: { kind: "audio", prompt: "朗读旁白" },
          },
        }),
        makeNode("inner_agent", "worker", {
          prefabId: "builtin:agent",
          overrides: {
            mcpServers: ["chamber-mcp"],
            cliToolKits: ["cli-ffmpeg"],
            authority: { role: "commander", commanderId: "C-01", skills: [{ skillId: "skill-chamber-qa" }] },
          },
        }),
        makeNode("inner_claude", "worker", {
          overrides: {
            externalAgent: {
              enabled: true,
              runtimeId: "claude",
              protocol: "claude-stream-json",
              command: "claude",
            },
          },
        }),
      ]);

      const graph = makeGraph("portable-deps-demo", "Portable Deps Demo", [
        makeNode("n_codex", "worker", {
          prefabId: "builtin:agent-codex",
        }),
        makeNode("n_mcp_zero", "script", {
          prefabId: "builtin:mcp-tool-node",
          overrides: {
            mcpToolNode: { enabled: true, serverId: "github-mcp", toolName: "list_prs" },
          },
        }),
        makeNode("n_user_rev", "worker", {
          prefabId: "user:mcp-reviewer",
          overrides: {
            cliToolKits: ["cli-stripe"],
            authority: { role: "commander", commanderId: "C-02", skills: [{ skillId: "skill-security" }] },
            desktop: { enabled: true } as unknown as NodeInstanceDef["overrides"]["desktop"],
          },
        }),
        makeNode("n_img", "worker", {
          prefabId: "builtin:media-image",
          overrides: {
            mediaGen: { kind: "image", prompt: "水墨山水" },
          },
        }),
        makeNode("n_chamber", "subgraph", {
          prefabId: "builtin:chamber",
          overrides: {
            subgraph: {
              mode: "chamber",
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              inlineGraph: innerChamberGraph,
            },
          },
        }),
      ]);

      packageStore.commitVersion(graph, { timestamp: 1_700_000_000_000, message: "init" });
      packageStore.saveLayout({ schemaVersion: 1, graphId: graph.id, nodes: {} });
      catalog.registerGraph({
        graphId: graph.id,
        name: graph.name,
        profileTags: [],
        version: 1,
        dir: graph.id,
      });

      const host = {
        d: { catalog, packageStore, prefabs },
        now: () => 1_700_000_000_000,
      } as unknown as RunControllerHost;

      const exported = exportGraph(host, graph.id, {
        portable: true,
        includePrefabs: true,
        redactSecrets: true,
      }) as {
        bundleFormat: string;
        prefabs: NodePrefabDef[];
        dependencies: ReturnType<typeof extractPortableDependencies>;
      };

      assert.equal(exported.bundleFormat, "calcite.portable.v1");
      assert.equal(exported.prefabs.some((p) => p.id === "user:mcp-reviewer"), true);
      assert.deepEqual(exported.dependencies, {
        mcpServers: ["chamber-mcp", "github-mcp", "user-prefab-mcp"],
        cliToolKits: ["cli-ffmpeg", "cli-stripe"],
        skills: ["skill-chamber-qa", "skill-security"],
        modelModalities: ["audio", "image", "text", "vision"],
        externalAgents: ["claude", "codex"],
      });

      // 部分能力缺失时：ready=false 且精确列出缺失项与告警
      const partialCheck = inspectPortableImportDependencies(exported, {
        mcpServers: ["github-mcp"],
        cliToolKits: ["cli-stripe"],
        skills: ["skill-security"],
        modelModalities: ["text", "image"],
        externalAgents: ["codex"],
      });
      assert.equal(partialCheck.ready, false);
      assert.deepEqual(partialCheck.missing, {
        mcpServers: ["chamber-mcp", "user-prefab-mcp"],
        cliToolKits: ["cli-ffmpeg"],
        skills: ["skill-chamber-qa"],
        modelModalities: ["audio", "vision"],
        externalAgents: ["claude"],
      });
      assert.equal(partialCheck.warnings.length, 5);

      // 全部能力齐备（大小写无关匹配）：ready=true，0 缺失，0 告警
      const fullCheck = inspectPortableImportDependencies(JSON.stringify(exported), {
        mcpServers: ["GITHUB-MCP", "chamber-mcp", "user-prefab-mcp"],
        cliToolKits: ["cli-ffmpeg", "cli-stripe"],
        skills: ["skill-chamber-qa", "skill-security"],
        modelModalities: ["text", "image", "audio", "vision"],
        externalAgents: ["codex", "claude"],
      });
      assert.equal(fullCheck.ready, true);
      assert.deepEqual(fullCheck.missing, {
        mcpServers: [],
        cliToolKits: [],
        skills: [],
        modelModalities: [],
        externalAgents: [],
      });
      assert.deepEqual(fullCheck.warnings, []);

      // 兼容旧版无 dependencies 字段的导出包：依然递归扫描室节点并检出全部依赖
      const legacyBundle = { ...(exported as Record<string, unknown>) };
      delete legacyBundle.dependencies;
      const legacyCheck = inspectPortableImportDependencies(legacyBundle, {
        modelModalities: ["text"],
      });
      assert.equal(legacyCheck.ready, false);
      assert.ok(legacyCheck.required.mcpServers.includes("chamber-mcp"));
      assert.ok(legacyCheck.required.mcpServers.includes("user-prefab-mcp"));
      assert.ok(legacyCheck.required.externalAgents.includes("claude"));
    });
  });
});

describe("RT-5 · Batch Prefab Usage Upgrade (plan & apply)", () => {
  it("dry-runs version deltas + newly inherited defaults (incl. chambers) and applies upgrades while preserving explicit overrides", async () => {
    await withTempDir("calcite-rt5-upgrade-", async (wsDir) => {
      const registry = new PrefabRegistry({ workspaceDir: wsDir });
      registry.loadAll();

      // 1) 创建 v1 预制件
      const v1 = registry.save(
        makePrefabInput("ws:doc-writer", {
          defaults: {
            persona: "v1-default-persona",
            maxTokens: 2048,
            paramValues: { tone: "formal" },
          },
        }),
      );
      assert.equal(v1.version, 1);

      // 2) 构建两张图（含顶层多节点、已同步节点、已归档节点、以及嵌套室节点内的实例）
      const graphA = makeGraph("g-alpha", "Alpha Workflow", [
        makeNode("writer_custom", "worker", {
          prefabId: "ws:doc-writer",
          syncedPrefabVersion: 1,
          overrides: {
            persona: "custom-alpha-persona",
            maxTokens: 4096, // 将与 v2 默认值相同（冗余覆盖）
            paramValues: { tone: "casual" },
          },
        }),
        makeNode("writer_synced", "worker", {
          prefabId: "ws:doc-writer",
          syncedPrefabVersion: 2,
          overrides: {},
        }),
        makeNode("writer_archived", "worker", {
          prefabId: "ws:doc-writer",
          syncedPrefabVersion: 1,
          lifecycle: "archived",
          overrides: { persona: "archived" },
        }),
      ]);

      const graphB = makeGraph("g-beta", "Beta Workflow", [
        makeNode("ch_outer", "subgraph", {
          prefabId: "builtin:chamber",
          overrides: {
            subgraph: {
              mode: "chamber",
              targetGraphId: "",
              inputMap: {},
              outputMap: {},
              inlineGraph: makeGraph("__ch_beta", "Beta Chamber", [
                makeNode("inner_writer", "worker", {
                  prefabId: "ws:doc-writer",
                  syncedPrefabVersion: 1,
                  overrides: { label: "室内部文档作者" },
                }),
              ]),
            },
          },
        }),
      ]);

      // 3) 将 ws:doc-writer 升级至 v2（新增 thinkingLevel 与 paramValues.language，更新 maxTokens）
      const v2 = registry.save(
        makePrefabInput("ws:doc-writer", {
          defaults: {
            persona: "v2-default-persona",
            maxTokens: 4096,
            thinkingLevel: "medium",
            paramValues: { tone: "formal", language: "zh-CN" },
          },
        }),
      );
      assert.equal(v2.version, 2);

      // 4) Dry-run 规划
      const plan = planPrefabUsagesUpgrade([graphA, graphB], "ws:doc-writer", 2, registry);
      assert.equal(plan.dryRun, true);
      assert.equal(plan.currentRegistryVersion, 2);
      assert.equal(plan.totalMatchedNodes, 3, "archived node must be excluded");
      assert.equal(plan.totalUpgradableNodes, 2);
      assert.deepEqual(plan.affectedGraphIds, ["g-alpha", "g-beta"]);

      const alphaCustom = plan.graphs[0]!.nodes.find((n) => n.nodeUid === "writer_custom")!;
      assert.equal(alphaCustom.fromVersion, 1);
      assert.equal(alphaCustom.toVersion, 2);
      assert.equal(alphaCustom.needsUpgrade, true);
      assert.deepEqual(alphaCustom.preservedOverrideKeys, ["maxTokens", "paramValues", "persona"]);
      assert.deepEqual(alphaCustom.redundantOverrideKeys, ["maxTokens"]);
      assert.ok(alphaCustom.newlyInheritedDefaultKeys.includes("thinkingLevel"));
      assert.ok(alphaCustom.newlyInheritedDefaultKeys.includes("paramValues.language"));
      assert.equal(alphaCustom.newlyInheritedDefaultKeys.includes("persona"), false);

      const betaInner = plan.graphs[1]!.nodes[0]!;
      assert.equal(betaInner.nodeUid, "inner_writer");
      assert.deepEqual(betaInner.chamberPath, ["ch_outer"]);
      assert.deepEqual(betaInner.preservedOverrideKeys, ["label"]);
      assert.ok(betaInner.newlyInheritedDefaultKeys.includes("thinkingLevel"));

      // 5) 应用批量升级（默认严格保留全部显式 overrides，且不修改原图对象）
      const applied = applyPrefabUsagesUpgrade([graphA, graphB], "ws:doc-writer", 2, registry);
      assert.equal(applied.upgradedNodesCount, 2);
      assert.deepEqual(applied.upgradedGraphIds, ["g-alpha", "g-beta"]);
      // 原图保持不可变
      assert.equal(graphA.nodes.writer_custom!.syncedPrefabVersion, 1);
      assert.equal(
        graphB.nodes.ch_outer!.overrides.subgraph!.inlineGraph!.nodes.inner_writer!.syncedPrefabVersion,
        1,
      );

      // 新图已推进 syncedPrefabVersion 且完整保留显式覆盖，同时自动继承 v2 新增默认值
      const nextAlphaNode = applied.graphs[0]!.nodes.writer_custom!;
      assert.equal(nextAlphaNode.syncedPrefabVersion, 2);
      assert.equal(nextAlphaNode.overrides.persona, "custom-alpha-persona");
      assert.equal(nextAlphaNode.overrides.maxTokens, 4096);
      assert.deepEqual(nextAlphaNode.overrides.paramValues, { tone: "casual" });

      const effectiveAlpha = registry.resolveInstance(nextAlphaNode);
      assert.equal(effectiveAlpha.persona, "custom-alpha-persona");
      assert.equal(effectiveAlpha.thinkingLevel, "medium");
      assert.deepEqual(effectiveAlpha.paramValues, { tone: "casual", language: "zh-CN" });

      const nextBetaInner =
        applied.graphs[1]!.nodes.ch_outer!.overrides.subgraph!.inlineGraph!.nodes.inner_writer!;
      assert.equal(nextBetaInner.syncedPrefabVersion, 2);
      assert.equal(nextBetaInner.overrides.label, "室内部文档作者");
      assert.equal(registry.resolveInstance(nextBetaInner).persona, "v2-default-persona");

      // 6) 再次执行严格幂等（0 变更）
      const secondRun = applyPrefabUsagesUpgrade(applied.graphs, "ws:doc-writer", 2, registry);
      assert.equal(secondRun.upgradedNodesCount, 0);
      assert.deepEqual(secondRun.upgradedGraphIds, []);

      // 7) 可选 pruneRedundantOverrides: true 只清理与 v2 默认值一致的冗余键，仍保留差异化定制
      const pruned = applyPrefabUsagesUpgrade([graphA], "ws:doc-writer", 2, registry, {
        pruneRedundantOverrides: true,
      });
      const prunedNode = pruned.graphs[0]!.nodes.writer_custom!;
      assert.equal(prunedNode.syncedPrefabVersion, 2);
      assert.equal(prunedNode.overrides.persona, "custom-alpha-persona");
      assert.equal(prunedNode.overrides.maxTokens, undefined, "redundant override equal to v2 default should be pruned");
      assert.deepEqual(prunedNode.overrides.paramValues, { tone: "casual" });
    });
  });
});
