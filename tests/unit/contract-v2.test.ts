/**
 * M0 —— @calcite/contract v2 契约单测。
 *
 * 覆盖：
 * 1) 旧 7 种 NodeKind 与 reject / required / optional / disabled 边的无损迁移；
 * 2) canonicalJson 键序无关 / undefined 忽略 / 数组保序、canonicalDeepEqual、sha256Hex；
 * 3) 全部领域异常类的 httpStatus / code / data；
 * 4) 4 个新包骨架可被正常 import。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArchiveCorruptError,
  BudgetExceededError,
  CalciteError,
  GraphConflictError,
  GraphValidationError,
  PrefabError,
  ResourceNotFoundError,
  assertSafeFileComponent,
  canonicalDeepEqual,
  canonicalJson,
  migrateLegacyGraphDef,
  sha256Hex,
  type CanvasScene,
  type ClearOptions,
  type ClearReport,
  type CompiledNodePlan,
  type ExecutionBranch,
  type ExecutionPlanV2,
  type ExecutorFactoryV2,
  type GraphDef,
  type GraphDiagnostic,
  type GraphTopologyDef,
  type NodeDef,
  type NodeExecutorV2,
  type NodeHooksV2,
  type NodeRequestV2,
  type NodeResultV2,
  type SlotEntryRecord,
} from "@calcite/contract";

// ═══════════════════════════════════════════════════════════
// 测试夹具：一张覆盖全部旧 kind / 边语义 / 可迁移字段的旧图
// ═══════════════════════════════════════════════════════════

function legacyAllKinds(): GraphDef {
  return {
    id: "legacy-all",
    name: "旧图全量",
    version: "1.3",
    maxLoopCount: 7,
    metadata: { owner: "wave-0" },
    nodes: {
      // 故意打乱插入顺序，验证迁移输出与键序无关。
      snk: { id: "snk", kind: "black", persona: "输出", black: { outputPath: "out.md" } },
      src: {
        id: "src",
        kind: "white",
        persona: "输入",
        white: { active: true, defaultContent: "目标", supply: "limited", quota: 3 },
      },
      eng: {
        id: "eng",
        kind: "engineer",
        persona: "工程师",
        model: "claude-opus-5",
        tools: ["read", "write"],
        references: ["rules.md"],
        maxTokens: 4096,
        session: { persistent: true, path: "sessions/eng" },
      },
      insp: { id: "insp", kind: "inspector", persona: "质检", tools: ["read"] },
      plan: { id: "plan", kind: "planner", persona: "规划", planner: { tool: "submit_plan" } },
      read: { id: "read", kind: "reader", persona: "检索", reader: { tools: ["read", "grep"] } },
      ag: {
        id: "ag",
        kind: "agent",
        persona: "通用",
        fanout: {
          worker: { kind: "engineer", persona: "临时工", tools: ["write"], model: "claude-sonnet-5-5" },
          parallel: false,
          join: "json",
        },
      },
      sp: { id: "sp", kind: "agent", persona: "需求", assistant: { tool: "submit_spec" } },
    },
    edges: {
      e_rej: { id: "e_rej", from: "insp", to: "eng", required: true, annotation: "reject" },
      e_req: { id: "e_req", from: "src", to: "eng", required: true, annotation: "data" },
      e_opt: { id: "e_opt", from: "eng", to: "insp", required: false, annotation: "data" },
      e_dis: { id: "e_dis", from: "plan", to: "read", required: true, enabled: false },
      e_rej_opt: { id: "e_rej_opt", from: "insp", to: "plan", required: false, annotation: "reject" },
    },
  };
}

function migrateFixture(): GraphTopologyDef {
  return migrateLegacyGraphDef(legacyAllKinds());
}

// ═══════════════════════════════════════════════════════════
// 1. 旧图迁移
// ═══════════════════════════════════════════════════════════

test("迁移：7 种旧 NodeKind → primitive + builtin prefabId", () => {
  const topology = migrateFixture();
  const expected: Array<[string, NodeDef["kind"], string, string]> = [
    ["src", "white", "source", "builtin:source-task"],
    ["snk", "black", "sink", "builtin:sink-artifact"],
    ["eng", "engineer", "worker", "builtin:engineer"],
    ["plan", "planner", "worker", "builtin:planner"],
    ["read", "reader", "worker", "builtin:reader"],
    ["ag", "agent", "worker", "builtin:agent"],
    ["sp", "agent", "worker", "builtin:agent"],
    ["insp", "inspector", "judge", "builtin:inspector"],
  ];
  for (const [uid, kind, primitive, prefabId] of expected) {
    const node = topology.nodes[uid];
    assert.ok(node, `节点 ${uid} 应存在`);
    assert.equal(node.uid, uid);
    assert.equal(node.primitive, primitive, `${kind} 的原语`);
    assert.equal(node.prefabId, prefabId, `${kind} 的预制件`);
    assert.equal(node.lifecycle, "active");
    assert.equal(node.execMode, "active");
  }
  assert.equal(Object.keys(topology.nodes).length, 8);
});

test("迁移：保留 maxLoopCount / persona / tools / references / maxTokens / session", () => {
  const topology = migrateFixture();
  assert.equal(topology.schemaVersion, 2);
  assert.equal(topology.id, "legacy-all");
  assert.equal(topology.name, "旧图全量");
  assert.equal(topology.maxLoopCount, 7);
  assert.equal(topology.version, 1);
  assert.deepEqual(topology.profileTags, []);
  assert.deepEqual(topology.metadata, { owner: "wave-0" });

  const eng = topology.nodes.eng;
  assert.equal(eng.overrides.label, "eng");
  assert.equal(eng.overrides.persona, "工程师");
  assert.equal(eng.overrides.model, "claude-opus-5");
  assert.deepEqual(eng.overrides.tools, ["read", "write"]);
  assert.deepEqual(eng.overrides.references, ["rules.md"]);
  assert.equal(eng.overrides.maxTokens, 4096);
  assert.deepEqual(eng.overrides.session, { persistent: true, path: "sessions/eng" });
});

test("迁移：white/black 配置与边界节点无工具", () => {
  const topology = migrateFixture();
  const src = topology.nodes.src;
  assert.deepEqual(src.overrides.source, {
    active: true,
    defaultContent: "目标",
    supply: "limited",
    quota: 3,
  });
  assert.equal(src.overrides.toolMode, "none");
  assert.equal(src.overrides.sink, undefined);

  const snk = topology.nodes.snk;
  assert.deepEqual(snk.overrides.sink, { outputPath: "out.md" });
  assert.equal(snk.overrides.toolMode, "none");
});

test("迁移：planner / inspector / reader / assistant 的输出契约与工具强约束", () => {
  const topology = migrateFixture();

  assert.deepEqual(topology.nodes.plan.overrides.outputContract, {
    mode: "plan_json",
    toolName: "submit_plan",
  });

  assert.deepEqual(topology.nodes.insp.overrides.outputContract, {
    mode: "verdict",
    toolName: "judge_decision",
  });

  assert.deepEqual(topology.nodes.sp.overrides.outputContract, {
    mode: "spec_json",
    toolName: "submit_spec",
  });

  const read = topology.nodes.read;
  assert.equal(read.overrides.toolMode, "readonly");
  assert.deepEqual(read.overrides.tools, ["read", "grep"]);
});

test("迁移：fanout 映射到预制件引用与 worker 覆盖", () => {
  const topology = migrateFixture();
  const fanout = topology.nodes.ag.overrides.fanout;
  assert.ok(fanout);
  assert.equal(fanout.workerPrefabId, "builtin:engineer");
  assert.deepEqual(fanout.workerOverrides, {
    persona: "临时工",
    tools: ["write"],
    model: "claude-sonnet-5-5",
  });
  assert.equal(fanout.parallel, false);
  assert.equal(fanout.join, "json");
});

test("迁移：边语义 reject / required / optional / disabled", () => {
  const edges = migrateFixture().edges;

  assert.equal(edges.e_req.kind, "required");
  assert.equal(edges.e_req.enabled, true);
  assert.equal(edges.e_req.conditionRoute, undefined);
  assert.equal(edges.e_req.from, "src");
  assert.equal(edges.e_req.to, "eng");

  // 旧 optional 数据边（P0-08）：迁为独立 optional 语义，不借用 conditional "*"。
  assert.equal(edges.e_opt.kind, "optional");
  assert.equal(edges.e_opt.conditionRoute, undefined);

  // reject 边无论 required 与否都保持 reject，且不携带 conditionRoute。
  assert.equal(edges.e_rej.kind, "reject");
  assert.equal(edges.e_rej.conditionRoute, undefined);
  assert.equal(edges.e_rej_opt.kind, "reject");
  assert.equal(edges.e_rej_opt.conditionRoute, undefined);

  assert.equal(edges.e_dis.kind, "required");
  assert.equal(edges.e_dis.enabled, false);
});

test("迁移：maxLoopCount 缺省为 5；不修改入参", () => {
  const legacy = legacyAllKinds();
  const withoutLoop = { ...legacy, maxLoopCount: undefined };
  assert.equal(migrateLegacyGraphDef(withoutLoop).maxLoopCount, 5);

  const snapshot = structuredClone(legacy);
  migrateLegacyGraphDef(legacy);
  assert.deepEqual(legacy, snapshot, "迁移器不得修改入参");
});

test("迁移：确定性（节点/边按 ID 排序，与插入顺序无关）", () => {
  const legacy = legacyAllKinds();
  const reversed: GraphDef = {
    ...legacy,
    nodes: Object.fromEntries(Object.entries(legacy.nodes).reverse()),
    edges: Object.fromEntries(Object.entries(legacy.edges).reverse()),
  };
  const a = migrateLegacyGraphDef(legacy);
  const b = migrateLegacyGraphDef(reversed);

  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.deepEqual(Object.keys(a.nodes), [...Object.keys(a.nodes)].sort());
  assert.deepEqual(Object.keys(a.edges), [...Object.keys(a.edges)].sort());
});

test("迁移：未知节点种类 fail-loud", () => {
  const legacy = legacyAllKinds();
  const bad = structuredClone(legacy) as unknown as {
    nodes: Record<string, { kind: string }>;
  };
  bad.nodes.eng.kind = "wizard";
  assert.throws(() => migrateLegacyGraphDef(bad as unknown as GraphDef), TypeError);
});

test("assertSafeFileComponent：Windows ADS / 保留名 / 尾随点全部拒绝", () => {
  const safe = ["ws__eng-rust.prefab.json", "graph-001", "a_b.c-d", "run.2026"];
  for (const value of safe) assert.doesNotThrow(() => assertSafeFileComponent(value, "文件名"));

  for (const value of [
    "ws:eng.prefab.json", // NTFS ADS
    "a<b", // 非法字符
    "a|b",
    "a?b",
    "a*b",
    'a"b',
    "a/b",
    "a\b",
    "CON",
    "con.txt",
    "COM1",
    "LPT9.json",
    "trail.",
    "trail ",
    "ctrlname",
    "",
  ]) {
    assert.throws(() => assertSafeFileComponent(value, "文件名"), Error, `应拒绝 ${JSON.stringify(value)}`);
  }
});

test("M4 执行器契约与补洞字段已导出（编译期冒烟）", () => {
  const hooks: NodeHooksV2 = {
    askHuman: async () => "ok",
    askGate: async () => ({ requestId: "g1", action: "approve", decidedAt: 1 }),
    spawn: async (_parent, req) => ({ childId: req.childId ?? "c1", content: "ok" }),
    onToolTrace: () => undefined,
    blackboardWrite: () => ({ version: 1 }),
  };
  const plan = {} as CompiledNodePlan;
  const request: NodeRequestV2 = {
    node: plan,
    input: "x",
    entry: 1,
    blackboardSlice: { spec: { value: "v", version: 1 } },
    cwd: ".",
    hooks,
  };
  const result: NodeResultV2 = {
    content: "done",
    verdict: "PASS",
    testCounts: { passed: 1, failed: 0, skipped: 0 },
  };
  const executor: NodeExecutorV2 = {
    nodeUid: "n1",
    execute: async (req) => ({ ...result, content: req.input }),
    reset: async () => undefined,
    refresh: () => undefined,
    dispose: () => undefined,
  };
  const factory: ExecutorFactoryV2 = { create: async () => executor };
  const entry: SlotEntryRecord = {
    entry: 1,
    runId: "r",
    branchId: "main",
    nodeUid: "n1",
    timestamp: 1,
    status: "completed",
    inputsByEdge: {},
    blackboardReadVersions: {},
    inputHash: "i",
    configHash: "c",
    output: { content: "x" },
    artifactRefs: [],
    toolTraceIds: [],
    assurance: "recorded",
    deliveredByEdge: { e1: { content: "x", hash: "h" } },
  };
  const options: ClearOptions = { includeDownstream: true, clearSessions: false, forceThroughPinned: true };
  const report: ClearReport = {
    clearedNodeUids: [],
    skippedPinnedUids: [],
    clearedEntryCount: 0,
    pinBlockedBoundaryUids: ["p1"],
  };
  const branch: ExecutionBranch = { id: "br-x", name: "x", createdAt: 1, anchorSnap: "refs/calcite/snaps/x" };
  const scene: CanvasScene = { nodes: [], edges: [], gaps: [], archivedDrawer: [] };
  const compiled: CompiledNodePlan = { ...plan, syncedPrefabVersion: 1 };
  const planV2: ExecutionPlanV2 = {
    graphId: "g",
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: {},
    edges: {},
    topoOrder: [],
    reverseAdj: {},
    forwardAdj: {},
    exclusiveBranchNodes: {},
    rejectResetSubgraph: { r1: ["mid"] },
  };
  assert.equal(request.entry, 1);
  assert.equal(result.verdict, "PASS");
  assert.equal(typeof factory.create, "function");
  assert.equal(entry.deliveredByEdge?.e1.hash, "h");
  assert.equal(options.forceThroughPinned, true);
  assert.deepEqual(report.pinBlockedBoundaryUids, ["p1"]);
  assert.equal(branch.anchorSnap, "refs/calcite/snaps/x");
  assert.deepEqual(scene.archivedDrawer, []);
  assert.equal(compiled.syncedPrefabVersion, 1);
  assert.deepEqual(planV2.rejectResetSubgraph, { r1: ["mid"] });
});

// ═══════════════════════════════════════════════════════════
// 2. 规范化 JSON 与哈希
// ═══════════════════════════════════════════════════════════

test("canonicalJson：键序无关（含嵌套对象）", () => {
  const a = { b: 1, a: { d: 2, c: 3 } };
  const b = { a: { c: 3, d: 2 }, b: 1 };
  assert.equal(canonicalJson(a), canonicalJson(b));
});

test("canonicalJson：忽略 undefined 属性", () => {
  assert.equal(
    canonicalJson({ a: 1, b: undefined, c: { d: undefined, e: 2 } }),
    canonicalJson({ a: 1, c: { e: 2 } }),
  );
});

test("canonicalJson：数组保序、元素 undefined 落为 null", () => {
  assert.equal(canonicalJson([1, [2, 3]]), canonicalJson([1, [2, 3]]));
  assert.notEqual(canonicalJson([1, [2, 3]]), canonicalJson([1, [3, 2]]));
  assert.equal(canonicalJson([undefined, 1]), "[null,1]");
});

test("canonicalJson：循环引用 / 非有限数字 fail-loud", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), TypeError);
  assert.throws(() => canonicalJson({ n: Number.NaN }), TypeError);
  assert.throws(() => canonicalJson({ n: Number.POSITIVE_INFINITY }), TypeError);
});

test("canonicalDeepEqual：键序无关、undefined 等价、数组有序", () => {
  assert.equal(canonicalDeepEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), true);
  assert.equal(canonicalDeepEqual({ a: 1 }, { a: 1, b: undefined }), true);
  assert.equal(canonicalDeepEqual({ a: 1 }, { a: 2 }), false);
  assert.equal(canonicalDeepEqual([1, 2], [2, 1]), false);
});

test("sha256Hex：标准向量与确定性", () => {
  assert.equal(
    sha256Hex(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assert.equal(
    sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(sha256Hex("abc"), sha256Hex("abc"));
  assert.equal(sha256Hex("abc").length, 64);
});

// ═══════════════════════════════════════════════════════════
// 3. 领域异常
// ═══════════════════════════════════════════════════════════

test("领域异常：GraphConflictError 409", () => {
  const err = new GraphConflictError("g1", 3, 5);
  assert.ok(err instanceof CalciteError);
  assert.ok(err instanceof Error);
  assert.equal(err.name, "GraphConflictError");
  assert.equal(err.httpStatus, 409);
  assert.equal(err.code, "GRAPH_VERSION_CONFLICT");
  assert.deepEqual(err.data, { baseVersion: 3, currentVersion: 5 });
});

test("领域异常：GraphValidationError 422 携带 diagnostics", () => {
  const diagnostics: GraphDiagnostic[] = [
    { code: "E01", severity: "error", message: "自环", edgeId: "e1" },
    { code: "W01", severity: "warning", message: "孤立节点", nodeId: "n1" },
  ];
  const err = new GraphValidationError("g1", diagnostics);
  assert.equal(err.httpStatus, 422);
  assert.equal(err.code, "GRAPH_VALIDATION_FAILED");
  assert.deepEqual(err.data, { diagnostics });
});

test("领域异常：BudgetExceededError 402", () => {
  const err = new BudgetExceededError(1.5, 1);
  assert.equal(err.httpStatus, 402);
  assert.equal(err.code, "BUDGET_EXCEEDED");
  assert.deepEqual(err.data, { totalUsd: 1.5, limitUsd: 1 });
});

test("领域异常：ResourceNotFoundError 404", () => {
  const err = new ResourceNotFoundError("graph", "g1");
  assert.equal(err.httpStatus, 404);
  assert.equal(err.code, "RESOURCE_NOT_FOUND");
  assert.deepEqual(err.data, { resource: "graph", id: "g1" });
});

test("领域异常：ArchiveCorruptError 500", () => {
  const err = new ArchiveCorruptError("archive/slots/x/meta.json");
  assert.equal(err.httpStatus, 500);
  assert.equal(err.code, "STORAGE_CORRUPT");
  assert.deepEqual(err.data, { filePath: "archive/slots/x/meta.json", detail: undefined });
});

test("领域异常：PrefabError 422 携带 reason/detail", () => {
  const err = new PrefabError("prefab_cycle", ["a", "b", "a"]);
  assert.equal(err.httpStatus, 422);
  assert.equal(err.code, "PREFAB_ERROR");
  assert.deepEqual(err.data, { reason: "prefab_cycle", detail: ["a", "b", "a"] });
});

test("领域异常：toJSON 只暴露 code/message/httpStatus/data", () => {
  const json = new GraphConflictError("g1", 1, 2).toJSON();
  assert.deepEqual(json, {
    code: "GRAPH_VERSION_CONFLICT",
    message: json.message,
    httpStatus: 409,
    data: { baseVersion: 1, currentVersion: 2 },
  });
  assert.equal(typeof json.message, "string");
});

// ═══════════════════════════════════════════════════════════
// 4. 新包骨架
// ═══════════════════════════════════════════════════════════

test("M0 新包骨架可被正常 import", async () => {
  const packages = ["@calcite/prefab", "@calcite/archive", "@calcite/vcs", "@calcite/audit"];
  for (const name of packages) {
    const mod: unknown = await import(name);
    assert.equal(typeof mod, "object", `${name} 应可 import`);
    assert.notEqual(mod, null);
  }
});
