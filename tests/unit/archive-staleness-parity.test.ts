/**
 * Cycle 1 · Track B01 — HASHED_CONFIG_KEYS 完备性守卫与 dirty_only 缓存失效端到端测试。
 *
 * 验证：
 * 1. HASHED_CONFIG_KEYS 与 NON_EXECUTION_CONFIG_KEYS 互斥且精确覆盖 NodeConfig 全部 50 个键；
 * 2. @calcite/contract、@calcite/archive、@calcite/graph 三处导出的键集 100% 同源一致；
 * 3. 补齐的 17 个执行字段变更均会改变 configHash；6 个非执行字段变更绝不改变 configHash；
 * 4. MessageFlowRuntimeV2 在 dirty_only 模式下，变更 mountGrants / mcpServers / cliToolKits /
 *    knowledgeAccess / decisionGate / browser / desktop / appSpecialist 均会强制失效缓存并重跑节点，
 *    而仅改 label / retry 时 100% 命中槽位缓存（0 次重跑）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HASHED_CONFIG_KEYS as CONTRACT_HASHED,
  NON_EXECUTION_CONFIG_KEYS as CONTRACT_NON_EXEC,
  type ExecutorFactoryV2,
  type GraphTopologyDef,
  type NodeConfig,
} from "@calcite/contract";
import {
  HASHED_CONFIG_KEYS as ARCHIVE_HASHED,
  NON_EXECUTION_CONFIG_KEYS as ARCHIVE_NON_EXEC,
  SlotArchiveStore,
  StalenessEngine,
} from "@calcite/archive";
import {
  HASHED_CONFIG_KEYS as GRAPH_HASHED,
  NON_EXECUTION_CONFIG_KEYS as GRAPH_NON_EXEC,
  compileGraphV2,
  computeConfigHash,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { MessageFlowRuntimeV2 } from "@calcite/runtime";

/** 显式列举 Required<NodeConfig> 的完整样本对象：任何新增字段未补齐均会触发 TS 编译报错。 */
function makeCompleteNodeConfig(): Required<NodeConfig> {
  return {
    label: "Base Node",
    persona: "base persona",
    model: "model-a",
    provider: "prov-a",
    thinkingLevel: "low",
    maxTokens: 1024,
    toolMode: "readonly",
    tools: ["read"],
    references: ["ref-1"],
    outputContract: { mode: "text" },
    joinPolicy: "AND",
    retry: { maxAttempts: 1, backoffMs: 10, retryOn: [] },
    blackboardReads: ["k_in"],
    blackboardWrites: ["k_out"],
    workspaceIsolation: "shared",
    snapshotBeforeRun: false,
    nodeClass: "agent",
    source: { active: true, defaultContent: "seed" },
    trigger: { kind: "schedule", enabled: false },
    sink: { outputPath: "out.md", format: "markdown" },
    script: { runtime: "command", command: "echo hi" },
    gate: { allowEditPayload: false },
    subgraph: { targetGraphId: "sub-1", inputMap: {}, outputMap: {} },
    mediaGen: { kind: "image", count: 1 },
    videoCompose: { aspectRatio: "16:9", fps: 24, defaultSceneSec: 4 },
    bundleOps: { mode: "pack" },
    knowledge: { storeKind: "rag" },
    collection: { kind: "folder", items: [] },
    verifier: { mode: "ai_verify" },
    wiring: { kind: "reroute" },
    fanout: { workerPrefabId: "builtin:engineer" },
    session: { persistent: true },
    mountGrants: [{ alias: "docs", access: "readonly" }],
    ports: { inputs: [{ id: "in", label: "In", dataType: "text" }] },
    mcpServers: ["srv-a"],
    cliToolKits: ["kit-a"],
    knowledgeAccess: { vault: "readonly", knowledgeLibrary: "readonly" },
    cabinetMounts: ["cab-1"],
    specCarrierPath: "docs/spec.md",
    exposedControls: [{ key: "temp", label: "Temp", type: "number", defaultValue: 1 }],
    paramValues: { temp: 1 },
    socketizedParams: [],
    toolPromptOverrides: { read: "custom hint" },
    browser: { startUrl: "https://example.com", autoScreenshot: false },
    desktop: { maxSteps: 10, allowLaunchApp: false },
    authority: { role: "worker", ownerCommanderId: "C-01" },
    assistantProxy: { mode: "listener" },
    appSpecialist: { appId: "wechat", defaultMode: "read" },
    decisionGate: { enabled: true, mode: "choice" },
    attentionJoin: { enabled: true },
    commander: { status: "idle" },
    sharedNode: { ownerCommanderId: "C-01", sharerCommanderIds: ["C-02"] },
    workTerminal: { steps: [{ id: "s1", command: "echo hi", longRunning: false }] },
    workBrowser: { displayMode: "headless", sourceMode: "url", url: "https://example.com" },
    flowLoop: { role: "driver", mode: "count", count: 2, maxIterations: 10 },
    stepMode: "single_turn",
    stateBinding: { messagesKey: "messages", autoAppendMessages: true },
    interrupt: { before: false, after: false },
    toolNode: { enabled: true, tools: ["read"], parallel: true },
    externalAgent: { enabled: true, protocol: "codex-jsonl", command: "codex" },
    mcpToolNode: { enabled: true, serverId: "srv-a", toolName: "ping" },
  };
}

const NEWLY_ADDED_17_KEYS = [
  "mountGrants",
  "mcpServers",
  "cliToolKits",
  "knowledgeAccess",
  "toolPromptOverrides",
  "browser",
  "desktop",
  "ports",
  "trigger",
  "wiring",
  "blackboardWrites",
  "authority",
  "assistantProxy",
  "appSpecialist",
  "decisionGate",
  "attentionJoin",
  "commander",
] as const;

test("HASHED_CONFIG_KEYS 与 NON_EXECUTION_CONFIG_KEYS 穷尽覆盖 NodeConfig 且三包同源一致", () => {
  assert.deepEqual([...ARCHIVE_HASHED], [...CONTRACT_HASHED]);
  assert.deepEqual([...GRAPH_HASHED], [...CONTRACT_HASHED]);
  assert.deepEqual([...ARCHIVE_NON_EXEC], [...CONTRACT_NON_EXEC]);
  assert.deepEqual([...GRAPH_NON_EXEC], [...CONTRACT_NON_EXEC]);

  const hashedSet = new Set<string>(ARCHIVE_HASHED);
  const nonExecSet = new Set<string>(ARCHIVE_NON_EXEC);

  // 无重复项
  assert.equal(hashedSet.size, ARCHIVE_HASHED.length, "HASHED_CONFIG_KEYS 不得有重复键");
  assert.equal(nonExecSet.size, ARCHIVE_NON_EXEC.length, "NON_EXECUTION_CONFIG_KEYS 不得有重复键");

  // 严格互斥
  for (const key of hashedSet) {
    assert.equal(nonExecSet.has(key), false, `键 "${key}" 不能同时属于 HASHED 与 NON_EXECUTION`);
  }

  // 并集精确覆盖全部 keyof NodeConfig
  const allNodeConfigKeys = new Set(Object.keys(makeCompleteNodeConfig()));
  const union = new Set([...hashedSet, ...nonExecSet]);
  assert.deepEqual([...union].sort(), [...allNodeConfigKeys].sort(), "两集合并集必须精确等于 keyof NodeConfig");

  // 17 个曾漏配执行字段全部进入 HASHED_CONFIG_KEYS
  for (const key of NEWLY_ADDED_17_KEYS) {
    assert.ok(hashedSet.has(key), `执行字段 "${key}" 必须在 HASHED_CONFIG_KEYS 中`);
  }
});

test("全部 17 个执行字段 + exposedControls 变更必改变 configHash，5 个非执行字段变更绝不改变 configHash，且双包哈希字节级一致", () => {
  const base = makeCompleteNodeConfig();
  const baseArchiveHash = StalenessEngine.computeConfigHash(base, "worker");
  const baseGraphHash = computeConfigHash(base, "worker");
  assert.equal(baseArchiveHash, baseGraphHash, "StalenessEngine 与 @calcite/graph 的 computeConfigHash 必须字节级一致");

  // primitive 变更必须同时改变两处哈希且保持跨包一致
  for (const prim of ["source", "worker", "judge", "script", "gate", "sink", "subgraph"] as const) {
    const hArchive = StalenessEngine.computeConfigHash(base, prim);
    const hGraph = computeConfigHash(base, prim);
    assert.equal(hArchive, hGraph, `primitive=${prim} 时跨包 computeConfigHash 必须完全一致`);
    if (prim !== "worker") {
      assert.notEqual(hArchive, baseArchiveHash, `primitive 变更（worker -> ${prim}）必须改变 StalenessEngine.computeConfigHash`);
      assert.notEqual(hGraph, baseGraphHash, `primitive 变更（worker -> ${prim}）必须改变 @calcite/graph computeConfigHash`);
    }
  }

  const executionMutations: Record<(typeof NEWLY_ADDED_17_KEYS)[number] | "exposedControls_defaultValue" | "exposedControls_bindPath", Partial<NodeConfig>> = {
    mountGrants: { mountGrants: [{ alias: "docs", access: "readwrite" }] },
    mcpServers: { mcpServers: ["srv-a", "srv-b"] },
    cliToolKits: { cliToolKits: ["kit-b"] },
    knowledgeAccess: { knowledgeAccess: { vault: "readwrite", knowledgeLibrary: "off" } },
    toolPromptOverrides: { toolPromptOverrides: { read: "updated hint" } },
    browser: { browser: { startUrl: "https://example.org", autoScreenshot: true } },
    desktop: { desktop: { maxSteps: 25, allowLaunchApp: true } },
    ports: { ports: { inputs: [{ id: "in2", label: "In2", dataType: "json" }] } },
    trigger: { trigger: { kind: "webhook", enabled: true } },
    wiring: { wiring: { kind: "hub", groupName: "G2" } },
    blackboardWrites: { blackboardWrites: ["k_out", "k_extra"] },
    authority: { authority: { role: "commander", commanderId: "C-02", level: 1 } },
    assistantProxy: { assistantProxy: { mode: "controller" } },
    appSpecialist: { appSpecialist: { appId: "wechat", defaultMode: "write" } },
    decisionGate: { decisionGate: { enabled: true, mode: "sparse_noul", threshold: 0.7 } },
    attentionJoin: { attentionJoin: { enabled: false } },
    commander: { commander: { status: "planning", plan: "v2" } },
    exposedControls_defaultValue: {
      exposedControls: [{ key: "temp", label: "Temp", type: "number", defaultValue: 2 }],
    },
    exposedControls_bindPath: {
      exposedControls: [{ key: "temp", label: "Temp", type: "number", defaultValue: 1, bindPath: "maxTokens" }],
    },
  };

  for (const [field, patch] of Object.entries(executionMutations)) {
    const mutated: NodeConfig = { ...base, ...patch };
    const hArchive = StalenessEngine.computeConfigHash(mutated, "worker");
    const hGraph = computeConfigHash(mutated, "worker");
    assert.equal(hArchive, hGraph, `"${field}" 变更后两包哈希必须保持一致`);
    assert.notEqual(
      hArchive,
      baseArchiveHash,
      `StalenessEngine.computeConfigHash 必须感知 "${field}" 变更`,
    );
    assert.notEqual(
      hGraph,
      baseGraphHash,
      `@calcite/graph computeConfigHash 必须感知 "${field}" 变更`,
    );
  }

  const nonExecutionMutations: Partial<NodeConfig>[] = [
    { label: "Renamed Node" },
    { retry: { maxAttempts: 5, backoffMs: 500, retryOn: ["timeout"] } },
    { workspaceIsolation: "worktree" },
    { snapshotBeforeRun: true },
    { session: { persistent: false, path: "custom/session" } },
  ];

  for (const patch of nonExecutionMutations) {
    const mutated: NodeConfig = { ...base, ...patch };
    assert.equal(StalenessEngine.computeConfigHash(mutated, "worker"), baseArchiveHash);
    assert.equal(computeConfigHash(mutated, "worker"), baseGraphHash);
  }
});

test("MessageFlowRuntimeV2 dirty_only 实测：8 类高危执行字段变更必失效缓存重跑，纯展示变更 100% 命中缓存", async () => {
  const cases: Array<{ name: string; initial: Partial<NodeConfig>; updated: Partial<NodeConfig>; expectRerun: boolean }> = [
    {
      name: "mountGrants",
      initial: { mountGrants: [{ alias: "docs", access: "readonly" }] },
      updated: { mountGrants: [{ alias: "docs", access: "readwrite" }] },
      expectRerun: true,
    },
    {
      name: "mcpServers",
      initial: { mcpServers: ["srv-1"] },
      updated: { mcpServers: ["srv-1", "srv-2"] },
      expectRerun: true,
    },
    {
      name: "cliToolKits",
      initial: { cliToolKits: ["kit-1"] },
      updated: { cliToolKits: ["kit-2"] },
      expectRerun: true,
    },
    {
      name: "knowledgeAccess",
      initial: { knowledgeAccess: { vault: "readonly", knowledgeLibrary: "readonly" } },
      updated: { knowledgeAccess: { vault: "readwrite", knowledgeLibrary: "readonly" } },
      expectRerun: true,
    },
    {
      name: "decisionGate",
      initial: { decisionGate: { enabled: true, mode: "choice", threshold: 0.6 } },
      updated: { decisionGate: { enabled: true, mode: "sparse_noul", threshold: 0.8 } },
      expectRerun: true,
    },
    {
      name: "browser",
      initial: { browser: { startUrl: "https://a.example.com", autoScreenshot: false } },
      updated: { browser: { startUrl: "https://b.example.com", autoScreenshot: true } },
      expectRerun: true,
    },
    {
      name: "desktop",
      initial: { desktop: { maxSteps: 10, allowLaunchApp: false } },
      updated: { desktop: { maxSteps: 30, allowLaunchApp: true } },
      expectRerun: true,
    },
    {
      name: "appSpecialist",
      initial: { appSpecialist: { appId: "wechat", defaultMode: "read" } },
      updated: { appSpecialist: { appId: "wechat", defaultMode: "write" } },
      expectRerun: true,
    },
    {
      name: "exposedControls.defaultValue",
      initial: { exposedControls: [{ key: "temp", label: "Temp", type: "number", defaultValue: 1, bindPath: "maxTokens" }] },
      updated: { exposedControls: [{ key: "temp", label: "Temp", type: "number", defaultValue: 2, bindPath: "maxTokens" }] },
      expectRerun: true,
    },
    {
      name: "exposedControls.bindPath",
      initial: { exposedControls: [{ key: "temp", label: "Temp", type: "number", defaultValue: 1, bindPath: "maxTokens" }] },
      updated: { exposedControls: [{ key: "temp", label: "Temp", type: "number", defaultValue: 1, bindPath: "persona" }] },
      expectRerun: true,
    },
    {
      name: "label+retry (non-execution)",
      initial: { label: "Before", retry: { maxAttempts: 1, backoffMs: 10, retryOn: [] } },
      updated: { label: "After", retry: { maxAttempts: 3, backoffMs: 25, retryOn: ["timeout"] } },
      expectRerun: false,
    },
  ];

  for (const tc of cases) {
    const ws = mkdtempSync(join(tmpdir(), "calcite-stale-parity-"));
    try {
      const prefabs = new PrefabRegistry({ workspaceDir: ws });
      prefabs.loadAll();
      const archive = new SlotArchiveStore({ workspaceDir: ws });

      const srcVersion = prefabs.get("builtin:source-task")?.version ?? 1;
      const workerVersion = prefabs.get("builtin:engineer")?.version ?? 1;

      const makeTopo = (overrides: Partial<NodeConfig>): GraphTopologyDef => ({
        schemaVersion: 2,
        id: "g_parity",
        name: "Parity Test",
        version: 1,
        profileTags: [],
        maxLoopCount: 2,
        blackboard: {},
        nodes: {
          n_src: {
            uid: "n_src",
            prefabId: "builtin:source-task",
            syncedPrefabVersion: srcVersion,
            primitive: "source",
            lifecycle: "active",
            execMode: "active",
            overrides: { label: "Source", source: { active: true, defaultContent: "input" } },
          },
          n_worker: {
            uid: "n_worker",
            prefabId: "builtin:engineer",
            syncedPrefabVersion: workerVersion,
            primitive: "worker",
            lifecycle: "active",
            execMode: "active",
            overrides: {
              label: "Worker",
              toolMode: "none",
              snapshotBeforeRun: false,
              outputContract: { mode: "text" },
              ...overrides,
            },
          },
        },
        edges: {
          e1: { id: "e1", from: "n_src", to: "n_worker", kind: "required", enabled: true },
        },
      });

      let workerRuns = 0;
      const factory: ExecutorFactoryV2 = {
        async create(node) {
          return {
            nodeUid: node.uid,
            async execute() {
              if (node.uid === "n_worker") workerRuns++;
              return { content: `run-${workerRuns}` };
            },
            async reset() {},
            refresh() {},
            dispose() {},
          };
        },
      };

      // 第 1 次全量跑：落盘留档
      const topo1 = makeTopo(tc.initial);
      const rt1 = new MessageFlowRuntimeV2({ topology: topo1, prefabs, archive, executors: factory, runId: "r1" });
      const rep1 = await rt1.run({ graphId: "g_parity", branchId: "main", target: { mode: "full" } });
      assert.equal(rep1.status, "completed");
      assert.equal(workerRuns, 1);

      // 第 2 次 dirty_only：修改目标字段
      const topo2 = makeTopo(tc.updated);
      const plan1 = compileGraphV2(topo1, prefabs);
      const plan2 = compileGraphV2(topo2, prefabs);
      if (tc.expectRerun) {
        assert.notEqual(plan1.nodes.n_worker!.configHash, plan2.nodes.n_worker!.configHash, `${tc.name} 必须改变编译 configHash`);
      } else {
        assert.equal(plan1.nodes.n_worker!.configHash, plan2.nodes.n_worker!.configHash, `${tc.name} 不得改变编译 configHash`);
      }

      const rt2 = new MessageFlowRuntimeV2({ topology: topo2, prefabs, archive, executors: factory, runId: "r2" });
      const rep2 = await rt2.run({ graphId: "g_parity", branchId: "main", target: { mode: "dirty_only" } });
      assert.equal(rep2.status, "completed");
      if (tc.expectRerun) {
        assert.equal(rep2.staleness.n_worker?.status, "stale", `"${tc.name}" 必须将 n_worker 标记为 stale`);
        assert.ok(
          rep2.staleness.n_worker?.reasons.some((r) => r.code === "node_config_changed"),
          `"${tc.name}" 必须由 node_config_changed 触发标脏，实际：${JSON.stringify(rep2.staleness.n_worker?.reasons)}`,
        );
      } else {
        assert.equal(rep2.staleness.n_worker?.status, "fresh", `"${tc.name}" 不得标脏 n_worker`);
      }
      assert.equal(
        workerRuns,
        tc.expectRerun ? 2 : 1,
        tc.expectRerun
          ? `修改 "${tc.name}" 后 dirty_only 必须失效缓存并重跑节点`
          : `仅修改 "${tc.name}" 后 dirty_only 必须 100% 复用缓存`,
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  }
});
