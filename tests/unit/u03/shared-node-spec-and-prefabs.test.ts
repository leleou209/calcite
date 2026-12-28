/**
 * Wave 2 · Track 2C 单元测试：
 * - U01 共享契约（SharedNodeSpec / SelectionAdapter / storage-layout）纯数据与零环境依赖验证；
 * - U03 后端预制件拆包（builtins/*.ts ≤ 600 行、util.ts 收敛、100% 完整性）与 SHARED_NODE_SPECS 互斥完备验证。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_STORAGE_LAYOUT,
  NODE_PALETTE_GROUP_KEYS,
  STORAGE_FILE_MODES,
  STORAGE_LAYOUT_ENTRIES,
  WORKSPACE_STORAGE_LAYOUT,
  agentCorePaths,
  assertSafeStorageSegment,
  joinStoragePath,
  resolveNodeClass,
  workspaceAutomationPaths,
  workspaceCorePaths,
  workspaceDesktopShotsDir,
  workspaceGovernanceCommitsPath,
  workspaceGraphArchiveDir,
  workspaceGraphAssistantThreadsDir,
  workspaceGraphPaths,
  workspaceMediaGenDir,
  workspacePrefabsDir,
  workspaceTablesDir,
  type NodeClassId,
  type NodePrimitive,
  type SelectionAdapter,
  type SelectionAdapterRegistryPort,
  type SelectionOrigin,
  type SelectionRef,
} from "@calcite/contract";
import {
  BUILTIN_PREFABS,
  PRIMITIVE_FALLBACK_DEFAULTS,
  SHARED_NODE_SPECS,
  defaultNodeSize,
  getSharedNodeSpec,
  matchSharedNodeSpec,
} from "@calcite/prefab";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "../../..");
const CONTRACT_SRC = join(REPO_ROOT, "packages/contract/src");
const PREFAB_SRC = join(REPO_ROOT, "packages/prefab/src");

/** 编译期穷举校验：若 @calcite/contract 新增 NodeClassId 而此处未同步，tsc 会立即报错。 */
const NODE_CLASS_EXHAUSTIVE: Readonly<Record<NodeClassId, true>> = {
  resource: true,
  trigger: true,
  delivery: true,
  agent: true,
  verifier: true,
  media_image: true,
  media_video: true,
  bundle_ops: true,
  knowledge: true,
  collection: true,
  script: true,
  work_terminal: true,
  work_browser: true,
  flow_loop: true,
  gate: true,
  chamber: true,
  subgraph: true,
  wiring: true,
};

const ALL_NODE_CLASSES = Object.keys(NODE_CLASS_EXHAUSTIVE) as NodeClassId[];

const VALID_PRIMITIVES = new Set<NodePrimitive>([
  "source",
  "worker",
  "judge",
  "script",
  "gate",
  "sink",
  "subgraph",
]);

const VALID_GROUP_KEYS = new Set<string>(NODE_PALETTE_GROUP_KEYS);

test("SHARED_NODE_SPECS：动态覆盖全部 NodeClassId、几何与 layout-size 同源、纯语义 Token", () => {
  const registeredIds = SHARED_NODE_SPECS.map((s) => s.kindId);
  assert.equal(new Set(registeredIds).size, registeredIds.length, "kindId 不得重复");
  assert.deepEqual(
    [...registeredIds].sort(),
    [...ALL_NODE_CLASSES].sort(),
    "SHARED_NODE_SPECS 必须 100% 覆盖所有 NodeClassId",
  );

  for (const spec of SHARED_NODE_SPECS) {
    assert.ok(Object.isFrozen(spec), `${spec.kindId} spec 应冻结`);
    assert.ok(Object.isFrozen(spec.meta), `${spec.kindId}.meta 应冻结`);
    assert.ok(Object.isFrozen(spec.geometry), `${spec.kindId}.geometry 应冻结`);
    assert.ok(Object.isFrozen(spec.capabilities), `${spec.kindId}.capabilities 应冻结`);
    assert.ok(VALID_PRIMITIVES.has(spec.primitive), `${spec.kindId}.primitive 非法`);
    assert.ok(VALID_GROUP_KEYS.has(spec.meta.groupKey), `${spec.kindId}.meta.groupKey 非法`);
    assert.ok(spec.meta.labelKey.trim().length > 0, `${spec.kindId}.meta.labelKey 不能为空`);
    assert.ok(spec.meta.descriptionKey.trim().length > 0, `${spec.kindId}.meta.descriptionKey 不能为空`);
    assert.ok(spec.meta.icon.trim().length > 0, `${spec.kindId}.meta.icon 不能为空`);
    assert.match(
      spec.meta.accentToken,
      /^var\(--[a-z0-9-]+\)$/i,
      `${spec.kindId}.meta.accentToken 必须为语义 CSS 变量，禁止硬编码色值: ${spec.meta.accentToken}`,
    );
    assert.ok(spec.meta.keywords.length > 0, `${spec.kindId}.meta.keywords 不能为空`);

    // 几何与 layout-size 同源核验
    const expectedSize = defaultNodeSize({ primitive: spec.primitive, nodeClass: spec.kindId });
    assert.deepEqual(
      spec.geometry.defaultSize,
      { width: expectedSize.width, height: expectedSize.height },
      `${spec.kindId} defaultSize 必须与 defaultNodeSize 一致`,
    );
    assert.deepEqual(
      spec.geometry.minSize,
      { width: expectedSize.minWidth, height: expectedSize.minHeight },
      `${spec.kindId} minSize 必须与 defaultNodeSize 一致`,
    );

    // 规范 07：usesKnowledgeAccess 仅 Agent 节点启用
    assert.equal(
      spec.capabilities.usesKnowledgeAccess,
      spec.kindId === "agent",
      `${spec.kindId} usesKnowledgeAccess 必须仅在 agent 启用`,
    );

    // getSharedNodeSpec 一致性
    assert.equal(getSharedNodeSpec(spec.kindId), spec);
  }
});

test("matchSharedNodeSpec：所有 NodeClassId 与全部内置预制件严格互斥且唯一命中", () => {
  for (const kindId of ALL_NODE_CLASSES) {
    const spec = getSharedNodeSpec(kindId);
    const patch = spec.defaultConfigPatch?.() ?? {};
    const ctx = { primitive: spec.primitive, config: patch };
    const matched = SHARED_NODE_SPECS.filter((s) => s.match(ctx));
    assert.equal(
      matched.length,
      1,
      `kindId=${kindId} 默认配置应仅命中 1 个 spec，实际=${matched.map((m) => m.kindId).join(",")}`,
    );
    assert.equal(matched[0]!.kindId, kindId);
    assert.equal(matchSharedNodeSpec(ctx).kindId, kindId);
  }

  // 对全部 BUILTIN_PREFABS 逐一核验（从注册表动态派生，不写死数量）
  assert.ok(BUILTIN_PREFABS.length > 0);
  for (const def of BUILTIN_PREFABS) {
    const expectedKind = resolveNodeClass(def.primitive, def.defaults);
    const ctx = { primitive: def.primitive, prefabId: def.id, config: def.defaults };
    const matched = SHARED_NODE_SPECS.filter((s) => s.match(ctx));
    assert.equal(
      matched.length,
      1,
      `prefab ${def.id} 应仅命中 1 个 spec，实际=${matched.map((m) => m.kindId).join(",")}`,
    );
    assert.equal(
      matched[0]!.kindId,
      expectedKind,
      `prefab ${def.id} 命中结果必须与 resolveNodeClass 一致`,
    );
  }
});

test("BUILTIN_PREFABS 完整性与拆包体积门禁（builtins.ts 瘦身、builtins/*.ts ≤ 600 行、util.ts 已收敛）", () => {
  const seenIds = new Set<string>();
  for (const def of BUILTIN_PREFABS) {
    assert.ok(def.id.startsWith("builtin:"), `非法 builtin id: ${def.id}`);
    assert.ok(!seenIds.has(def.id), `重复 builtin id: ${def.id}`);
    seenIds.add(def.id);
    assert.ok(def.description.trim().length > 0, `${def.id} description 不能为空`);
    assert.ok(VALID_PRIMITIVES.has(def.primitive), `${def.id} primitive 非法`);
    assert.ok(Object.isFrozen(def), `${def.id} 必须冻结`);
    assert.ok(Object.isFrozen(def.defaults), `${def.id}.defaults 必须冻结`);
    assert.ok(def.annotation && Object.isFrozen(def.annotation), `${def.id}.annotation 必须冻结`);
    assert.ok(def.canonical && Object.isFrozen(def.canonical), `${def.id}.canonical 必须冻结`);
    assert.ok(typeof def.aiPrompt === "string" && def.aiPrompt.trim().length > 0, `${def.id}.aiPrompt 不能为空`);
  }

  // 所有 7 原语均具备兜底默认配置
  for (const prim of VALID_PRIMITIVES) {
    assert.ok(PRIMITIVE_FALLBACK_DEFAULTS[prim], `缺少原语兜底配置: ${prim}`);
  }

  // 拆包文件行数检查
  const facadeLines = readFileSync(join(PREFAB_SRC, "builtins.ts"), "utf8").split(/\r?\n/).length;
  assert.ok(facadeLines <= 50, `builtins.ts 兼容入口应保持精简 (<=50L)，实际 ${facadeLines}L`);

  const builtinsDir = join(PREFAB_SRC, "builtins");
  assert.ok(existsSync(builtinsDir), "packages/prefab/src/builtins/ 目录必须存在");
  const files = readdirSync(builtinsDir).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length >= 9, `builtins/*.ts 应按大类拆分 (>=9 个文件)，实际 ${files.length}`);
  for (const file of files) {
    const lineCount = readFileSync(join(builtinsDir, file), "utf8").split(/\r?\n/).length;
    assert.ok(lineCount <= 600, `builtins/${file} 超出 600 行上限，实际 ${lineCount} 行`);
    assert.ok(lineCount <= 800, `builtins/${file} 违反 AG-06 800 行门禁，实际 ${lineCount} 行`);
  }

  // util.ts 已无外部引用并完成收敛清理
  assert.equal(existsSync(join(PREFAB_SRC, "util.ts")), false, "packages/prefab/src/util.ts 应已收敛并删除");
});

test("storage-layout：覆盖 10 类持久化路径、敏感文件声明 0600、纯路径拼接与穿越防护", () => {
  assert.equal(STORAGE_LAYOUT_ENTRIES.length, 10, "STORAGE_LAYOUT_ENTRIES 必须覆盖 10-residual-coverage-gaps.md §四 全部 10 项");
  const ids = STORAGE_LAYOUT_ENTRIES.map((e) => e.id);
  assert.equal(new Set(ids).size, 10, "storage layout entry id 不得重复");

  const byId = new Map(STORAGE_LAYOUT_ENTRIES.map((e) => [e.id, e]));
  assert.equal(byId.get("workspace-automations")?.mode, "0600");
  assert.equal(byId.get("workspace-core-state")?.mode, "0600");
  assert.equal(byId.get("agent-home-config")?.mode, "0600");
  assert.equal(byId.get("agent-home-config")?.atomicWrite, true);
  for (const entry of STORAGE_LAYOUT_ENTRIES) {
    assert.ok(entry.ownerUnits.length > 0, `${entry.id} 必须声明 ownerUnits`);
    assert.ok(entry.pattern.trim().length > 0, `${entry.id} 必须声明 pattern`);
  }

  assert.equal(STORAGE_FILE_MODES.automationSecrets, "0600");
  assert.equal(STORAGE_FILE_MODES.daemonLock, "0600");
  assert.equal(STORAGE_FILE_MODES.auth, "0600");
  assert.equal(STORAGE_FILE_MODES.daemonToken, "0600");

  // POSIX & Windows 路径拼接（零 node:path）
  assert.equal(joinStoragePath("C:\\work\\proj\\", ".calcite/graphs", "g1"), "C:/work/proj/.calcite/graphs/g1");
  assert.equal(joinStoragePath("/tmp/ws", WORKSPACE_STORAGE_LAYOUT.mountsFile), "/tmp/ws/.calcite/mounts.json");
  assert.equal(joinStoragePath("\\\\server\\share", "ws", ".calcite"), "//server/share/ws/.calcite");

  const gp = workspaceGraphPaths("/tmp/ws", "g_demo");
  assert.equal(gp.graphJson, "/tmp/ws/.calcite/graphs/g_demo/graph.json");
  assert.equal(gp.layoutJson, "/tmp/ws/.calcite/graphs/g_demo/layout.json");
  assert.equal(gp.versionsDir, "/tmp/ws/.calcite/graphs/g_demo/versions");
  assert.equal(workspaceGraphArchiveDir("/tmp/ws", "g_demo"), "/tmp/ws/.calcite/graphs/g_demo/archive/branches");
  assert.equal(workspaceGraphAssistantThreadsDir("/tmp/ws", "g_demo"), "/tmp/ws/.calcite/graphs/g_demo/assistant/threads");
  assert.equal(
    workspaceGovernanceCommitsPath("/tmp/ws", "abc123"),
    "/tmp/ws/.calcite/governance/v1/abc123/commits.jsonl",
  );

  const ap = workspaceAutomationPaths("/tmp/ws");
  assert.equal(ap.secretsJson, "/tmp/ws/.calcite/automations/secrets.json");
  assert.equal(workspaceMediaGenDir("/tmp/ws"), "/tmp/ws/.calcite/media-gen");
  assert.equal(workspaceDesktopShotsDir("/tmp/ws"), "/tmp/ws/.calcite/desktop-shots");
  assert.equal(workspaceTablesDir("/tmp/ws"), "/tmp/ws/.calcite/tables");
  assert.equal(workspacePrefabsDir("/tmp/ws"), "/tmp/ws/.calcite/prefabs");

  const cp = workspaceCorePaths("/tmp/ws");
  assert.equal(cp.daemonLock, "/tmp/ws/.calcite/daemon.lock");

  const agent = agentCorePaths("/tmp/agent-sandbox");
  assert.equal(agent.authJson, `/tmp/agent-sandbox/${AGENT_STORAGE_LAYOUT.authFile}`);
  assert.equal(agent.daemonToken, `/tmp/agent-sandbox/${AGENT_STORAGE_LAYOUT.daemonTokenFile}`);

  // 段穿越拦截
  for (const bad of ["", ".", "..", "a/b", "a\\b", "foo:bar", "CON", "nul.json", "bad.", "bad "]) {
    assert.throws(() => assertSafeStorageSegment(bad, "testId"), `非法段必须抛错: ${JSON.stringify(bad)}`);
  }
});

test("纯环境隔离：新增契约与规格文件零 React / DOM / node:path / node:fs 运行时导入", () => {
  const pureFiles = [
    join(CONTRACT_SRC, "node-unit-spec.ts"),
    join(CONTRACT_SRC, "selection-adapter.ts"),
    join(CONTRACT_SRC, "storage-layout.ts"),
    join(PREFAB_SRC, "shared-node-specs.ts"),
  ];
  for (const file of pureFiles) {
    const src = readFileSync(file, "utf8");
    assert.doesNotMatch(src, /from\s+["']react["']|from\s+["']react-dom/, `${file} 严禁导入 React`);
    assert.doesNotMatch(src, /from\s+["']node:(fs|path|os|child_process)["']/, `${file} 严禁导入 Node 运行时 IO 模块`);
    assert.doesNotMatch(src, /\b(window|document)\./, `${file} 严禁引用浏览器 DOM 全局对象`);
  }
});

test("SelectionAdapter 与 SelectionAdapterRegistryPort 契约可在纯无头 Node 闭环运作", async () => {
  const adapters = new Map<string, SelectionAdapter<unknown>>();
  const registry: SelectionAdapterRegistryPort = {
    register<THandle = unknown>(adapter: SelectionAdapter<THandle>) {
      adapters.set(adapter.id, adapter as SelectionAdapter<unknown>);
      return () => {
        adapters.delete(adapter.id);
      };
    },
    unregister(id: string) {
      return adapters.delete(id);
    },
    get<THandle = unknown>(id: string) {
      return adapters.get(id) as SelectionAdapter<THandle> | undefined;
    },
    list(originKind?: SelectionOrigin["kind"]) {
      const all = [...adapters.values()];
      return originKind ? all.filter((a) => a.originKind === originKind) : all;
    },
    async captureFrom<THandle = unknown>(id: string, ctx: Parameters<SelectionAdapter<THandle>["capture"]>[0], handle?: THandle) {
      const adapter = registry.get<THandle>(id);
      if (!adapter) return null;
      return adapter.capture(ctx, handle);
    },
    async revealRef<THandle = unknown>(id: string, ctx: Parameters<SelectionAdapter<THandle>["reveal"]>[0]) {
      const adapter = registry.get<THandle>(id);
      if (!adapter) return { status: "denied" };
      return adapter.reveal(ctx);
    },
  };

  const mockAdapter: SelectionAdapter<{ nodeUids: string[] }> = {
    id: "canvas:graph",
    originKind: "graph",
    canCapture: (h) => Boolean(h && h.nodeUids.length > 0),
    capture: (_ctx, h) => {
      if (!h || h.nodeUids.length === 0) return null;
      return {
        ref: {
          origin: { kind: "graph", chamberPath: [] },
          revision: "rev-1",
          target: { kind: "graphObjects", nodeUids: h.nodeUids, edgeIds: [] },
          snapshot: { label: "选中节点", images: [] },
        },
      };
    },
    reveal: ({ ref, expectedRevision }) =>
      expectedRevision && expectedRevision !== ref.revision
        ? { status: "snapshotOnly", matchedRevision: ref.revision }
        : { status: "exact", matchedRevision: ref.revision },
  };

  const dispose = registry.register(mockAdapter);
  assert.equal(registry.list("graph").length, 1);

  const captured = await registry.captureFrom("canvas:graph", {}, { nodeUids: ["n1"] });
  assert.ok(captured);
  assert.equal(captured.ref.origin.kind, "graph");

  const ref: SelectionRef = { ...captured.ref, id: "sel_1", ordinal: 1 };
  assert.equal((await registry.revealRef("canvas:graph", { ref, expectedRevision: "rev-1" })).status, "exact");
  assert.equal((await registry.revealRef("canvas:graph", { ref, expectedRevision: "rev-2" })).status, "snapshotOnly");

  dispose();
  assert.equal(registry.list().length, 0);
});
