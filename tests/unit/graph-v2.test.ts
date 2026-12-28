/** @calcite/graph v2 单元测试：13 Error / 6 Warning / 编译 / GraphEditor / 画布映射。 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GraphValidationError,
  type CanvasNode,
  type EdgeDefV2,
  type GraphLayoutDef,
  type GraphOp,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeInstanceDef,
  type StaleState,
} from "@calcite/contract";
import {
  GraphEditor,
  GraphPackageStore,
  compileGraphV2,
  diagnoseGraphV2,
  diffCanvasToOps,
  extractLayoutPatch,
  toCanvasModel,
} from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";

const sharedWorkspace = mkdtempSync(join(tmpdir(), "calcite-graph-v2-test-"));
const prefabs = new PrefabRegistry({ workspaceDir: sharedWorkspace });
prefabs.loadAll();
after(() => rmSync(sharedWorkspace, { recursive: true, force: true }));

// ═══════════════════════════════════════════════════════════
// 夹具
// ═══════════════════════════════════════════════════════════

function prefabNode(
  uid: string,
  prefabId: string,
  extra: Partial<NodeInstanceDef> = {},
): NodeInstanceDef {
  const def = prefabs.get(prefabId);
  assert.ok(def, `预制件 ${prefabId} 必须存在`);
  return {
    uid,
    primitive: def.primitive,
    prefabId,
    syncedPrefabVersion: def.version,
    overrides: {},
    lifecycle: "active",
    execMode: "active",
    ...extra,
  };
}

function edge(
  id: string,
  from: string,
  to: string,
  kind: EdgeDefV2["kind"] = "required",
  extra: Partial<EdgeDefV2> = {},
): EdgeDefV2 {
  return { id, from, to, kind, enabled: true, ...extra };
}

function topology(
  id: string,
  nodes: NodeInstanceDef[],
  edges: EdgeDefV2[],
  extra: Partial<GraphTopologyDef> = {},
): GraphTopologyDef {
  return {
    schemaVersion: 2,
    id,
    name: id,
    profileTags: [],
    version: 1,
    maxLoopCount: 5,
    blackboard: {},
    nodes: Object.fromEntries(nodes.map((node) => [node.uid, node])),
    edges: Object.fromEntries(edges.map((item) => [item.id, item])),
    ...extra,
  };
}

/** 合法线性图：src → eng → insp → snk，外加 judge 的 reject 回流。 */
function linear(): GraphTopologyDef {
  return topology(
    "g",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("eng", "builtin:engineer"),
      prefabNode("insp", "builtin:inspector"),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e1", "src", "eng"),
      edge("e2", "eng", "insp"),
      edge("e3", "insp", "snk"),
      edge("e4", "insp", "eng", "reject"),
    ],
  );
}

function codes(graph: GraphTopologyDef, opts?: Parameters<typeof diagnoseGraphV2>[2]): string[] {
  return diagnoseGraphV2(graph, prefabs, opts).map((diag) => diag.code);
}

function clone(graph: GraphTopologyDef): GraphTopologyDef {
  return structuredClone(graph);
}

// ═══════════════════════════════════════════════════════════
// E01–E13（每条正反例）
// ═══════════════════════════════════════════════════════════

test("E01 self_loop：自环报错，合法图不报", () => {
  const graph = clone(linear());
  graph.edges.loop = edge("loop", "eng", "eng");
  assert.ok(codes(graph).includes("E01_self_loop"));
  assert.ok(!codes(linear()).includes("E01_self_loop"));
});

test("E02 unknown_node：不存在 / 已归档节点报错", () => {
  const graph = clone(linear());
  graph.edges.ghost = edge("ghost", "eng", "nope");
  graph.nodes.old = {
    uid: "old",
    primitive: "worker",
    overrides: {},
    lifecycle: "archived",
    execMode: "active",
  };
  graph.edges.oldEdge = edge("oldEdge", "eng", "old");
  const found = codes(graph).filter((code) => code === "E02_unknown_node");
  assert.equal(found.length, 2);
  assert.ok(!codes(linear()).includes("E02_unknown_node"));
});

test("E03 required_cycle：required 成环报错，reject 回流不误报", () => {
  const graph = clone(linear());
  graph.edges.cyc = edge("cyc", "eng", "src");
  assert.ok(codes(graph).includes("E03_required_cycle"));
  assert.ok(!codes(linear()).includes("E03_required_cycle"));
});

test("E04 reject_invalid_source：reject 起点必须 judge/script", () => {
  const graph = clone(linear());
  graph.edges.badReject = edge("badReject", "eng", "src", "reject");
  assert.ok(codes(graph).includes("E04_reject_invalid_source"));
  assert.ok(!codes(linear()).includes("E04_reject_invalid_source"));
});

test("E05 reject_to_boundary：reject 不得指向 source/sink", () => {
  const graph = clone(linear());
  graph.edges.toSink = edge("toSink", "insp", "snk", "reject");
  assert.ok(codes(graph).includes("E05_reject_to_boundary"));
  assert.ok(!codes(linear()).includes("E05_reject_to_boundary"));
});

test("E04：gate 可作为 reject 起点（P1-22 对齐 GateDecision.reject）", () => {
  const graph = topology(
    "gate-reject",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("gate", "builtin:gate-approve"),
      prefabNode("eng", "builtin:engineer"),
    ],
    [edge("e1", "src", "gate"), edge("e2", "gate", "eng", "reject")],
  );
  assert.ok(!codes(graph).includes("E04_reject_invalid_source"));
});

test("E05：主动 source 禁回收，被动 source（active=false）放行（P1-40）", () => {
  const passive = clone(linear());
  passive.nodes.src = prefabNode("src", "builtin:source-task", {
    overrides: { source: { active: false } },
  });
  passive.edges.back = edge("back", "insp", "src", "reject");
  assert.ok(!codes(passive).includes("E05_reject_to_boundary"));

  const active = clone(passive);
  active.nodes.src = prefabNode("src", "builtin:source-task");
  assert.ok(codes(active).includes("E05_reject_to_boundary"));
});

test("E06 active_source_has_input：主动输入源不得有非回流入边", () => {
  const graph = clone(linear());
  graph.edges.intoSource = edge("intoSource", "eng", "src");
  assert.ok(codes(graph).includes("E06_active_source_has_input"));
  assert.ok(!codes(linear()).includes("E06_active_source_has_input"));
});

test("E07 data_from_sink：sink 不得有非 error 出边", () => {
  const graph = clone(linear());
  graph.edges.out = edge("out", "snk", "eng");
  assert.ok(codes(graph).includes("E07_data_from_sink"));
  assert.ok(!codes(linear()).includes("E07_data_from_sink"));

  const errorOnly = clone(linear());
  errorOnly.edges.errOut = edge("errOut", "snk", "eng", "error");
  assert.ok(!codes(errorOnly).includes("E07_data_from_sink"));
});

test("E08 judge_no_input：compile 报错，edit 降级 warning", () => {
  const graph = clone(linear());
  graph.nodes.lonelyJudge = prefabNode("lonelyJudge", "builtin:inspector");
  const compileDiags = diagnoseGraphV2(graph, prefabs);
  const compileE08 = compileDiags.find((diag) => diag.code === "E08_judge_no_input");
  assert.ok(compileE08, "compile 模式应有 E08");
  assert.equal(compileE08!.severity, "error");
  const editDiags = diagnoseGraphV2(graph, prefabs, { mode: "edit" });
  const editE08 = editDiags.find((diag) => diag.code === "E08_judge_no_input");
  assert.ok(editE08, "edit 模式仍应报告 E08（降级）");
  assert.equal(editE08!.severity, "warning");
  assert.ok(!codes(linear()).includes("E08_judge_no_input"));
});

test("E09 missing_prefab：预制件缺失 / 链损坏报错", () => {
  const graph = clone(linear());
  graph.nodes.bad = {
    uid: "bad",
    primitive: "worker",
    prefabId: "builtin:not-exist",
    overrides: {},
    lifecycle: "active",
    execMode: "active",
  };
  assert.ok(codes(graph).includes("E09_missing_prefab"));
  assert.ok(!codes(linear()).includes("E09_missing_prefab"));
});

test("E10 conditional_missing_route：缺 route / 非法起点严格报错；optional 不适用", () => {
  const missing = clone(linear());
  missing.edges.c = edge("c", "insp", "snk", "conditional");
  assert.ok(codes(missing).includes("E10_conditional_missing_route"));

  const badSource = clone(linear());
  badSource.edges.c = edge("c", "eng", "insp", "conditional", { conditionRoute: "A" });
  assert.ok(codes(badSource).includes("E10_conditional_missing_route"));

  // P0-08 后的严格语义：engineer 发 conditional "*" 也不再豁免。
  const starFromWorker = clone(linear());
  starFromWorker.edges.c = edge("c", "eng", "snk", "conditional", { conditionRoute: "*" });
  assert.ok(codes(starFromWorker).includes("E10_conditional_missing_route"));

  // 旧 optional 边已是独立 kind，不走 conditional 校验。
  const optional = clone(linear());
  optional.edges.c = edge("c", "eng", "snk", "optional");
  assert.ok(!codes(optional).includes("E10_conditional_missing_route"));
});

test("E10：outputContract.mode=route 但 routes 缺失/为空（P1-04）", () => {
  const graph = topology(
    "route-contract",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("router", "builtin:router", {
        overrides: {
          outputContract: { mode: "route", toolName: "judge_decision", routes: undefined },
        },
      }),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [edge("e1", "src", "router"), edge("e2", "router", "snk")],
  );
  assert.ok(codes(graph).includes("E10_conditional_missing_route"));

  const withRoutes = clone(graph);
  withRoutes.nodes.router.overrides = {
    outputContract: { mode: "route", toolName: "judge_decision", routes: ["pass", "fail"] },
  };
  assert.ok(!codes(withRoutes).includes("E10_conditional_missing_route"));
});

function xorGraph(joinPolicy: "AND" | "XOR"): GraphTopologyDef {
  return topology(
    "xor",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("router", "builtin:router"),
      prefabNode("a", "builtin:engineer"),
      prefabNode("b", "builtin:engineer"),
      prefabNode("m", "builtin:engineer", { overrides: { joinPolicy } }),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e0", "src", "router"),
      edge("eA", "router", "a", "conditional", { conditionRoute: "A" }),
      edge("eB", "router", "b", "conditional", { conditionRoute: "B" }),
      edge("e1", "a", "m"),
      edge("e2", "b", "m"),
      edge("e3", "m", "snk"),
    ],
  );
}

test("E11 xor_deadlock_risk：排他分支 AND 合流报错，XOR 不报", () => {
  assert.ok(codes(xorGraph("AND")).includes("E11_xor_deadlock_risk"));
  assert.ok(!codes(xorGraph("XOR")).includes("E11_xor_deadlock_risk"));
});

test("E12 subgraph_cycle：自引用与跨图包引用环", () => {
  const subgraphNode = (uid: string, target: string): NodeInstanceDef => ({
    uid,
    primitive: "subgraph",
    overrides: { label: uid, subgraph: { targetGraphId: target, inputMap: {}, outputMap: {} } },
    lifecycle: "active",
    execMode: "active",
  });

  const selfRef = topology("self", [subgraphNode("sg", "self")], []);
  assert.ok(codes(selfRef).includes("E12_subgraph_cycle"));

  const g1 = topology("g1", [subgraphNode("sg", "g2")], []);
  const g2 = topology("g2", [subgraphNode("sg2", "g1")], []);
  const chained = codes(g1, {
    loadSubgraph: (id) => (id === "g2" ? g2 : undefined),
  });
  assert.ok(chained.includes("E12_subgraph_cycle"));

  const g3 = topology("g3", [subgraphNode("sg3", "leaf")], []);
  const leaf = topology("leaf", [prefabNode("src", "builtin:source-task")], []);
  assert.ok(
    !codes(g3, { loadSubgraph: (id) => (id === "leaf" ? leaf : undefined) }).includes(
      "E12_subgraph_cycle",
    ),
  );
});

test("E13 unknown_blackboard_key：未声明黑板键报错，声明后放行", () => {
  const graph = clone(linear());
  graph.nodes.eng.overrides = { blackboardReads: ["project_spec"] };
  assert.ok(codes(graph).includes("E13_unknown_blackboard_key"));

  const declared = clone(graph);
  declared.blackboard = {
    project_spec: { key: "project_spec", title: "规格", valueType: "markdown" },
  };
  assert.ok(!codes(declared).includes("E13_unknown_blackboard_key"));
});

test("W01–W06：全部 Warning 可被识别且不阻断", () => {
  const graph = topology(
    "warn",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("eng", "builtin:engineer", {
        syncedPrefabVersion: 0,
        overrides: {
          outputContract: { mode: "text", acceptance: ["应被核验"] },
        },
      }),
      prefabNode("insp", "builtin:inspector", {
        execMode: "bypass",
        overrides: { outputContract: { mode: "verdict", acceptance: [] } },
      }),
      prefabNode("dead", "builtin:reader"),
      prefabNode("lone", "builtin:reader"),
    ],
    [
      edge("e1", "src", "eng"),
      edge("e2", "eng", "insp"),
      edge("e3", "insp", "eng", "reject"),
      edge("e4", "src", "dead"),
    ],
  );
  const found = codes(graph);
  for (const code of [
    "W01_isolated_node",
    "W02_dead_end",
    "W03_acceptance_on_non_judge",
    "W04_empty_acceptance_array",
    "W05_prefab_outdated",
    "W06_bypass_type_mismatch",
  ]) {
    assert.ok(found.includes(code), `应包含 ${code}，实际：${found.join(", ")}`);
  }
  const errors = diagnoseGraphV2(graph, prefabs).filter((diag) => diag.severity === "error");
  assert.deepEqual(errors, []);
});

test("P1-23：archivedByNode 禁用的边不触发 E02", () => {
  const graph = clone(linear());
  graph.nodes.eng.lifecycle = "archived";
  graph.nodes.eng.archivedAt = 1;
  for (const id of ["e1", "e2", "e4"]) {
    graph.edges[id].enabled = false;
    graph.edges[id].archivedByNode = "eng";
  }
  const found = diagnoseGraphV2(graph, prefabs);
  assert.ok(!found.some((diag) => diag.code === "E02_unknown_node"));
});

test("P0-07：多跳 reject 产出 W07，编译预计算 rejectResetSubgraph", () => {
  const graph = topology(
    "multi-hop",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("a", "builtin:engineer"),
      prefabNode("b", "builtin:engineer"),
      prefabNode("judge", "builtin:inspector"),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e1", "src", "a"),
      edge("e2", "a", "b"),
      edge("e3", "b", "judge"),
      edge("e4", "judge", "snk"),
      edge("r", "judge", "a", "reject"),
    ],
  );
  const diags = diagnoseGraphV2(graph, prefabs);
  const w07 = diags.find((diag) => diag.code === "W07_reject_not_direct_upstream");
  assert.ok(w07);
  assert.match(w07.message, /b/);
  const plan = compileGraphV2(graph, prefabs);
  assert.deepEqual(plan.rejectResetSubgraph?.r, ["b"]);
  assert.ok(!codes(linear()).includes("W07_reject_not_direct_upstream"));
});

// ═══════════════════════════════════════════════════════════
// 编译
// ═══════════════════════════════════════════════════════════

test("compileGraphV2：Barrier / reject / error 通道与邻接表", () => {
  const graph = clone(linear());
  graph.edges.err = edge("err", "eng", "insp", "error");
  const plan = compileGraphV2(graph, prefabs);
  assert.equal(plan.graphId, "g");
  assert.deepEqual(plan.nodes.eng.barrierIncoming, ["e1"]);
  assert.deepEqual(plan.nodes.eng.rejectIncoming, ["e4"]);
  assert.deepEqual(plan.nodes.eng.errorOutgoing, ["err"]);
  assert.deepEqual(plan.nodes.insp.rejectOutgoing, ["e4"]);
  assert.deepEqual(plan.forwardAdj.eng, ["insp"]);
  assert.deepEqual(plan.reverseAdj.eng, ["src"]);
  assert.ok(plan.topoOrder.indexOf("src") < plan.topoOrder.indexOf("eng"));
  assert.ok(plan.topoOrder.indexOf("eng") < plan.topoOrder.indexOf("insp"));
  assert.equal(plan.nodes.eng.configHash.length, 64);
  assert.equal(plan.nodes.eng.syncedPrefabVersion, 1);
  assert.throws(
    () => compileGraphV2(structuredClone({ ...graph, edges: { ...graph.edges, bad: edge("bad", "eng", "eng") } }), prefabs),
    GraphValidationError,
  );
});

test("compileGraphV2：configHash 白名单（label 不影响、persona 影响）", () => {
  const a = clone(linear());
  a.nodes.eng.overrides = { label: "A" };
  const b = clone(linear());
  b.nodes.eng.overrides = { label: "B" };
  const c = clone(linear());
  c.nodes.eng.overrides = { persona: "changed" };

  const ha = compileGraphV2(a, prefabs).nodes.eng.configHash;
  const hb = compileGraphV2(b, prefabs).nodes.eng.configHash;
  const hc = compileGraphV2(c, prefabs).nodes.eng.configHash;
  assert.equal(ha, hb);
  assert.notEqual(ha, hc);
});

test("compileGraphV2：exclusiveBranchNodes 惰性映射与条件路由索引", () => {
  const plan = compileGraphV2(xorGraph("XOR"), prefabs);
  assert.deepEqual(plan.nodes.router.conditionalOutgoing, {
    A: ["eA"],
    B: ["eB"],
  });
  const branchA = plan.exclusiveBranchNodes.eA;
  const branchB = plan.exclusiveBranchNodes.eB;
  assert.ok(branchA.includes("a"));
  assert.ok(branchA.includes("m"));
  assert.ok(!branchA.includes("b"));
  assert.ok(!branchA.includes("src"));
  assert.ok(!branchA.includes("router"));
  assert.ok(branchB.includes("b"));
  assert.ok(!branchB.includes("a"));
});

test("P0-08：optional 边不入 Barrier / 不产生 exclusive，但计入可达与拓扑序", () => {
  const graph = topology(
    "optional",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("eng", "builtin:engineer"),
      prefabNode("insp", "builtin:inspector"),
      prefabNode("snk", "builtin:sink-artifact"),
    ],
    [
      edge("e1", "src", "eng"),
      edge("e2", "eng", "insp"),
      edge("e3", "insp", "snk"),
      edge("opt", "src", "insp", "optional"),
    ],
  );
  const plan = compileGraphV2(graph, prefabs);
  assert.deepEqual(plan.nodes.insp.barrierIncoming, ["e2"]);
  assert.deepEqual(plan.nodes.insp.incoming, ["e2", "opt"]);
  assert.deepEqual(plan.forwardAdj.src, ["eng", "insp"]);
  assert.deepEqual(plan.reverseAdj.insp, ["eng", "src"]);
  assert.ok(!("opt" in plan.exclusiveBranchNodes));
  assert.ok(plan.topoOrder.indexOf("src") < plan.topoOrder.indexOf("insp"));
  assert.deepEqual(plan.rejectResetSubgraph, {});
});

// ═══════════════════════════════════════════════════════════
// GraphPackageStore / GraphEditor
// ═══════════════════════════════════════════════════════════

function editorEnv(): {
  workspaceDir: string;
  store: GraphPackageStore;
  editor: GraphEditor;
  cleanup: () => void;
} {
  const workspaceDir = mkdtempSync(join(tmpdir(), "calcite-editor-test-"));
  const store = new GraphPackageStore(workspaceDir);
  const editor = new GraphEditor({ store, prefabs, now: () => 1_700_000_000_000 });
  return {
    workspaceDir,
    store,
    editor,
    cleanup: () => rmSync(workspaceDir, { recursive: true, force: true }),
  };
}

function bootstrapOps(): GraphOp[] {
  return [
    { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
    { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
    { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
    { op: "add_edge", edge: edge("e1", "src", "eng") },
    { op: "add_edge", edge: edge("e2", "eng", "snk") },
  ];
}

test("GraphEditor：空图建图 + 409 乐观锁 + 幂等去重", async () => {
  const env = editorEnv();
  try {
    const first = await env.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "k1",
      ops: bootstrapOps(),
    });
    assert.ok(first.ok);
    assert.equal(first.version, 1);
    assert.equal(first.deduplicated, false);

    const conflict = await env.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "k2",
      ops: [],
    });
    assert.equal(conflict.ok, false);
    if (!conflict.ok && conflict.code === 409) {
      assert.equal(conflict.baseVersion, 0);
      assert.equal(conflict.currentVersion, 1);
    } else {
      assert.fail("应为 409");
    }

    const replay = await env.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "k1",
      ops: bootstrapOps(),
    });
    assert.ok(replay.ok);
    assert.equal(replay.version, 1);
    assert.equal(replay.deduplicated, true);
    assert.equal(env.store.listVersions("g").length, 1);
  } finally {
    env.cleanup();
  }
});

test("GraphEditor：422 阻断且不 bump 版本（op 非法 / 诊断 error）", async () => {
  const env = editorEnv();
  try {
    await env.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: bootstrapOps() });

    const invalidOp = await env.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k2",
      ops: [{ op: "delete_edge", id: "nope" }],
    });
    assert.equal(invalidOp.ok, false);
    if (!invalidOp.ok) assert.equal(invalidOp.code, 422);

    const invalidGraph = await env.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k3",
      ops: [{ op: "instantiate_prefab", uid: "insp", prefabId: "builtin:inspector" }],
    });
    // edit 模式（默认）解除 E08 Catch-22：允许先放 judge，E08 降级 warning。
    assert.equal(invalidGraph.ok, true);
    if (invalidGraph.ok) {
      assert.equal(invalidGraph.version, 2);
      assert.ok(invalidGraph.warnings.some((diag) => diag.code === "E08_judge_no_input"));
    }
    // 运行前 compile 预检仍严格阻断。
    const precheck = env.editor.validate("g", [], { mode: "compile" });
    assert.equal(precheck.ok, false);
    assert.ok(
      precheck.diagnostics.some(
        (diag) => diag.code === "E08_judge_no_input" && diag.severity === "error",
      ),
    );
    assert.throws(
      () => compileGraphV2(env.store.loadTopology("g")!, prefabs),
      /E08_judge_no_input/,
    );
    assert.equal(env.store.loadTopology("g")?.version, 2);
  } finally {
    env.cleanup();
  }
});

test("GraphEditor：add_edge 同 id 重放幂等；不同 id 同源同口拒绝；不同来源接同一口允许", async () => {
  const env = editorEnv();
  try {
    const bootstrap: GraphOp[] = [
      { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "src2", prefabId: "builtin:source-task" },
      { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
      { op: "add_edge", edge: edge("e1", "src", "eng") },
    ];
    const first = await env.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: bootstrap });
    assert.ok(first.ok);

    // 同一 add_edge 操作重放（不同幂等键）：不报错、边数不增。
    const replay = await env.editor.apply("g", {
      baseVersion: first.version,
      idempotencyKey: "k2",
      ops: [{ op: "add_edge", edge: edge("e1", "src", "eng") }],
    });
    assert.ok(replay.ok, "同 id 重放必须幂等成功");
    const currentVersion = replay.ok ? replay.version : first.version;
    if (replay.ok) {
      assert.equal(Object.keys(replay.graph.edges).length, 1, "重放不得新增边");
    }

    // 不同 id、同源同目标口（显式写出缺省端口）→ 语义重复，422 拒绝且给可读错误。
    const duplicate = await env.editor.apply("g", {
      baseVersion: currentVersion,
      idempotencyKey: "k3",
      ops: [
        {
          op: "add_edge",
          edge: edge("e2", "src", "eng", "required", { fromPort: "required", toPort: "in" }),
        },
      ],
    });
    assert.equal(duplicate.ok, false);
    if (!duplicate.ok && duplicate.code === 422) {
      assert.equal(duplicate.diagnostics[0]?.code, "duplicate_edge");
      assert.match(duplicate.message, /已存在同源同目标口的边/);
    } else {
      assert.fail("语义重复边应返回 422");
    }
    assert.equal(env.store.loadTopology("g")?.version, currentVersion, "被拒绝的重复边不得 bump 版本");

    // 不同来源接入同一输入口仍是合法能力。
    const allowed = await env.editor.apply("g", {
      baseVersion: currentVersion,
      idempotencyKey: "k4",
      ops: [{ op: "add_edge", edge: edge("e3", "src2", "eng") }],
    });
    assert.ok(allowed.ok, "不同来源接同一端口必须允许");
    if (allowed.ok) assert.equal(Object.keys(allowed.graph.edges).length, 2);
  } finally {
    env.cleanup();
  }
});

test("E08 编辑期 Catch-22：edit 放行并警告，compile 仍阻断", async () => {
  const env = editorEnv();
  try {
    const ok = await env.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "k1",
      ops: [{ op: "instantiate_prefab", uid: "insp", prefabId: "builtin:inspector" }],
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.ok(ok.warnings.some((diag) => diag.code === "E08_judge_no_input"));
    }
    const pre = env.editor.validate("g", [], { mode: "compile" });
    assert.equal(pre.ok, false);
    assert.ok(
      pre.diagnostics.some(
        (diag) => diag.code === "E08_judge_no_input" && diag.severity === "error",
      ),
    );
    assert.throws(
      () => compileGraphV2(env.store.loadTopology("g")!, prefabs),
      /E08_judge_no_input/,
    );
  } finally {
    env.cleanup();
  }
});

test("GraphEditor：archive_node 禁用关联边，restore_node 精确恢复", async () => {
  const env = editorEnv();
  try {
    await env.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: bootstrapOps() });
    const archived = await env.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k2",
      ops: [{ op: "archive_node", uid: "eng", reason: "试验撤下" }],
    });
    assert.ok(archived.ok);
    let graph = env.store.loadTopology("g")!;
    assert.equal(graph.nodes.eng.lifecycle, "archived");
    assert.equal(graph.nodes.eng.archivedReason, "试验撤下");
    assert.equal(graph.edges.e1.enabled, false);
    assert.equal(graph.edges.e2.enabled, false);
    assert.equal((graph.edges.e1 as unknown as { archivedByNode?: string }).archivedByNode, "eng");

    const restored = await env.editor.apply("g", {
      baseVersion: graph.version,
      idempotencyKey: "k3",
      ops: [{ op: "restore_node", uid: "eng" }],
    });
    assert.ok(restored.ok);
    graph = env.store.loadTopology("g")!;
    assert.equal(graph.nodes.eng.lifecycle, "active");
    assert.equal(graph.edges.e1.enabled, true);
    assert.equal(graph.edges.e2.enabled, true);
    assert.equal((graph.edges.e1 as unknown as { archivedByNode?: string }).archivedByNode, undefined);
  } finally {
    env.cleanup();
  }
});

test("GraphEditor：双节点先后归档，共享边仅在两端都恢复后重新启用", async () => {
  const env = editorEnv();
  try {
    await env.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: bootstrapOps() });
    await env.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k2",
      ops: [{ op: "archive_node", uid: "eng" }],
    });
    await env.editor.apply("g", {
      baseVersion: 2,
      idempotencyKey: "k3",
      ops: [{ op: "archive_node", uid: "snk" }],
    });

    const restoredEng = await env.editor.apply("g", {
      baseVersion: 3,
      idempotencyKey: "k4",
      ops: [{ op: "restore_node", uid: "eng" }],
    });
    assert.ok(restoredEng.ok);
    let graph = env.store.loadTopology("g")!;
    assert.equal(graph.edges.e1.enabled, true, "e1 两端均 active，应恢复");
    assert.equal(graph.edges.e2.enabled, false, "e2 的对端 snk 仍归档，必须保持禁用");

    const restoredSnk = await env.editor.apply("g", {
      baseVersion: graph.version,
      idempotencyKey: "k5",
      ops: [{ op: "restore_node", uid: "snk" }],
    });
    assert.ok(restoredSnk.ok);
    graph = env.store.loadTopology("g")!;
    assert.equal(graph.edges.e2.enabled, true, "两端都恢复后共享边应恢复");
  } finally {
    env.cleanup();
  }
});

test("GraphEditor：purge_node_hard 必须二次确认", async () => {
  const env = editorEnv();
  try {
    await env.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: bootstrapOps() });

    const refused = await env.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k2",
      ops: [{ op: "purge_node_hard", uid: "eng", confirmUid: "src" }],
    });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.code, 422);

    const purged = await env.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k3",
      ops: [{ op: "purge_node_hard", uid: "eng", confirmUid: "eng" }],
    });
    assert.ok(purged.ok);
    const graph = env.store.loadTopology("g")!;
    assert.equal(graph.nodes.eng, undefined);
    assert.equal(graph.edges.e1, undefined);
    assert.equal(graph.edges.e2, undefined);
  } finally {
    env.cleanup();
  }
});

test("GraphEditor：group_to_subgraph 边界切割并新建图包", async () => {
  const env = editorEnv();
  try {
    await env.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: bootstrapOps() });
    const grouped = await env.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k2",
      ops: [{ op: "group_to_subgraph", nodeUids: ["eng"], newGraphId: "sub1" }],
    });
    assert.ok(grouped.ok);

    const parent = env.store.loadTopology("g")!;
    const subgraphUid = Object.keys(parent.nodes).find(
      (uid) => parent.nodes[uid].primitive === "subgraph",
    )!;
    assert.ok(subgraphUid);
    assert.equal(parent.nodes.eng, undefined);
    assert.equal(parent.edges.e1.to, subgraphUid);
    assert.equal(parent.edges.e2.from, subgraphUid);
    const config = prefabs.resolveInstance(parent.nodes[subgraphUid]);
    assert.equal(config.subgraph?.targetGraphId, "sub1");

    const sub = env.store.loadTopology("sub1")!;
    assert.ok(sub);
    assert.equal(sub.version, 1);
    assert.equal(Object.keys(sub.nodes).length, 3);
    assert.equal(Object.keys(sub.edges).length, 2);
    assert.equal(
      diagnoseGraphV2(parent, prefabs, {
        loadSubgraph: (id) => env.store.loadTopology(id),
      }).filter((diag) => diag.severity === "error").length,
      0,
    );
  } finally {
    env.cleanup();
  }
});

test("P1-36：GraphEditor 默认接线 store，子图环在 apply 阶段 422", async () => {
  const env = editorEnv();
  try {
    const subgraphConfig = (target: string): NodeConfig => ({
      label: "子图",
      persona: "",
      toolMode: "none",
      tools: [],
      references: [],
      outputContract: { mode: "text" },
      joinPolicy: "AND",
      retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
      blackboardReads: [],
      blackboardWrites: [],
      workspaceIsolation: "shared",
      snapshotBeforeRun: false,
      subgraph: { targetGraphId: target, inputMap: {}, outputMap: {} },
    });
    env.store.commitVersion(
      topology(
        "g1",
        [
          {
            uid: "sg",
            primitive: "subgraph",
            overrides: { label: "sg", subgraph: { targetGraphId: "g2", inputMap: {}, outputMap: {} } },
            lifecycle: "active",
            execMode: "active",
          },
        ],
        [],
      ),
      { timestamp: 1 },
    );

    const result = await env.editor.apply("g2", {
      baseVersion: 0,
      idempotencyKey: "k1",
      ops: [
        { op: "add_custom_node", uid: "sg2", primitive: "subgraph", config: subgraphConfig("g1") },
      ],
    });
    assert.equal(result.ok, false);
    if (!result.ok && result.code === 422) {
      assert.ok(result.diagnostics.some((diag) => diag.code === "E12_subgraph_cycle"));
    } else {
      assert.fail("子图环必须 422");
    }
    assert.equal(env.store.loadTopology("g2"), undefined, "422 不得落盘");
  } finally {
    env.cleanup();
  }
});

test("P0-03：GraphPackageStore 拒绝 Windows 保留名 / ADS 风格 graphId", () => {
  const env = editorEnv();
  try {
    for (const graphId of ["CON", "con.txt", "a:b", "trail.", "a<b"]) {
      assert.throws(() => env.store.loadTopology(graphId), Error, `应拒绝 ${graphId}`);
    }
    assert.equal(env.store.tryLoad("a:b"), undefined, "tryLoad 对非法 id 静默视为不存在");
  } finally {
    env.cleanup();
  }
});

test("GraphPackageStore：reconcileIndex 崩溃自愈 + 布局逻辑分离", () => {
  const env = editorEnv();
  try {
    env.store.commitVersion(linear(), { timestamp: 1 });
    // 模拟 Step 5.1 落版本后崩溃：版本 2 文件存在但 graph.json / index 仍停在 v1。
    const v2 = clone(linear());
    v2.version = 2;
    v2.nodes.eng.overrides = { persona: "v2" };
    mkdirSync(env.store.versionsDir("g"), { recursive: true });
    writeFileSync(join(env.store.versionsDir("g"), "2.json"), JSON.stringify(v2, null, 2), "utf8");

    const result = env.store.reconcileIndex("g");
    assert.equal(result.repaired, true);
    assert.equal(result.currentVersion, 2);
    assert.equal(env.store.loadTopology("g")?.version, 2);
    assert.deepEqual(
      env.store.listVersions("g").map((info) => info.version),
      [1, 2],
    );

    const layout: GraphLayoutDef = {
      schemaVersion: 1,
      graphId: "g",
      nodes: { src: { x: 1, y: 2, w: 3, h: 4 } },
    };
    env.store.saveLayout(layout);
    assert.equal(env.store.loadTopology("g")?.version, 2, "布局写入不得 bump 拓扑版本");
    assert.deepEqual(env.store.loadLayout("g"), layout);
  } finally {
    env.cleanup();
  }
});

// ═══════════════════════════════════════════════════════════
// B4 画布映射：全字段黄金图双向幂等
// ═══════════════════════════════════════════════════════════

function goldenTopology(): GraphTopologyDef {
  return topology(
    "golden",
    [
      prefabNode("src", "builtin:source-task"),
      prefabNode("assist", "builtin:assistant-spec"),
      prefabNode("plan", "builtin:planner", {
        overrides: {
          fanout: { workerPrefabId: "builtin:engineer", parallel: true, join: "newline" },
        },
      }),
      prefabNode("read", "builtin:reader"),
      prefabNode("eng", "builtin:engineer", { execMode: "bypass" }),
      prefabNode("insp", "builtin:inspector", {
        overrides: {
          outputContract: {
            mode: "verdict",
            toolName: "judge_decision",
            acceptance: ["全部单测通过"],
          },
        },
      }),
      prefabNode("router", "builtin:router", { execMode: "mute" }),
      prefabNode("script", "builtin:script-test"),
      prefabNode("gate", "builtin:gate-approve"),
      prefabNode("snk", "builtin:sink-artifact"),
      prefabNode("arch", "builtin:agent", { lifecycle: "archived", archivedAt: 1 }),
      {
        uid: "sub",
        primitive: "subgraph",
        overrides: {
          label: "子图节点",
          subgraph: { targetGraphId: "other", inputMap: {}, outputMap: {} },
        },
        lifecycle: "active",
        execMode: "active",
      },
    ],
    [
      edge("e1", "src", "eng"),
      edge("e2", "eng", "insp"),
      edge("e3", "script", "gate"),
      edge("e4", "gate", "snk"),
      edge("e5", "plan", "read"),
      edge("c1", "router", "read", "conditional", { conditionRoute: "*" }),
      edge("c2", "router", "gate", "conditional", { conditionRoute: "A" }),
      edge("r1", "insp", "eng", "reject"),
      edge("x1", "script", "gate", "error"),
      edge("d1", "read", "insp", "required", { enabled: false }),
    ],
    {
      blackboard: {
        spec: { key: "spec", title: "项目规格", valueType: "markdown" },
      },
    },
  );
}

test("canvas：全可选字段黄金图 toCanvasModel → diffCanvasToOps 严格零操作零 gaps", () => {
  const graph = goldenTopology();
  const layout: GraphLayoutDef = {
    schemaVersion: 1,
    graphId: "golden",
    nodes: { src: { x: 10, y: 20, w: 220, h: 96 } },
  };
  const staleness: Record<string, StaleState> = {
    eng: {
      nodeUid: "eng",
      status: "stale",
      reasons: [{ code: "upstream_output_changed", sourceId: "src", detail: "上游变了" }],
    },
    insp: { nodeUid: "insp", status: "pinned", reasons: [] },
  };
  const scene = toCanvasModel(
    graph,
    layout,
    prefabs,
    staleness,
    { insp: { pinned: true, latestEntry: 2, lastCostUsd: 0.5 } },
  );

  assert.equal(scene.nodes.length, 11);
  assert.equal(scene.archivedDrawer.length, 1);
  assert.equal(scene.archivedDrawer[0].uid, "arch");
  assert.deepEqual(scene.gaps, []);
  assert.equal(scene.edges.length, 10);

  const src = scene.nodes.find((node) => node.uid === "src")!;
  assert.deepEqual({ x: src.x, y: src.y, w: src.w, h: src.h }, { x: 10, y: 20, w: 220, h: 96 });
  assert.equal(scene.nodes.find((node) => node.uid === "eng")!.staleStatus, "stale");
  const insp = scene.nodes.find((node) => node.uid === "insp")!;
  assert.equal(insp.staleStatus, "pinned");
  assert.equal(insp.pinned, true);
  assert.equal(insp.latestEntry, 2);
  assert.equal(insp.lastCostUsd, 0.5);
  const pinShape = toCanvasModel(graph, undefined, prefabs, {}, {
    insp: { latestEntry: 1, pin: { pinned: true } },
  });
  assert.equal(pinShape.nodes.find((node) => node.uid === "insp")!.pinned, true);
  assert.equal(scene.nodes.find((node) => node.uid === "plan")!.overrideCount, 1);
  assert.ok(scene.nodes.every((node) => !(node.x === 0 && node.y === 0)));

  const { ops, gaps } = diffCanvasToOps(graph, scene, prefabs);
  assert.deepEqual(ops, []);
  assert.deepEqual(gaps, []);
  // 两参调用（specs/05 原始签名）同样必须严格幂等。
  assert.deepEqual(diffCanvasToOps(graph, scene), { ops: [], gaps: [] });

  const patch = extractLayoutPatch("golden", scene.nodes);
  assert.equal(patch.schemaVersion, 1);
  assert.deepEqual(patch.nodes.src, { x: 10, y: 20, w: 220, h: 96 });
  assert.equal(Object.keys(patch.nodes).length, 11);

  // 仅布局变化 → 仍无拓扑 ops。
  const moved = structuredClone(scene);
  moved.nodes[0] = { ...moved.nodes[0], x: 999, y: 888 };
  assert.deepEqual(diffCanvasToOps(graph, moved, prefabs).ops, []);
  assert.deepEqual(extractLayoutPatch({ graphId: "golden", nodes: moved.nodes }).nodes[scene.nodes[0].uid], {
    x: 999,
    y: 888,
    w: scene.nodes[0].w,
    h: scene.nodes[0].h,
  });
});

test("canvas：删除默认 archive_node（绝不 purge）/ 标签 patch / 边增删", () => {
  const graph = goldenTopology();
  const scene = toCanvasModel(graph, undefined, prefabs);

  const deleted = structuredClone(scene);
  deleted.nodes = deleted.nodes.filter((node) => node.uid !== "read");
  const deleteResult = diffCanvasToOps(graph, deleted, prefabs);
  assert.deepEqual(deleteResult.ops, [{ op: "archive_node", uid: "read" }]);
  assert.ok(!deleteResult.ops.some((op) => op.op === "purge_node_hard"));

  const renamed = structuredClone(scene);
  renamed.nodes = renamed.nodes.map((node) =>
    node.uid === "src" ? { ...node, label: "新的任务输入" } : node,
  );
  assert.deepEqual(diffCanvasToOps(graph, renamed, prefabs).ops, [
    { op: "patch_node_overrides", uid: "src", patch: { label: "新的任务输入" } },
  ]);

  const edgeDeleted = structuredClone(scene);
  edgeDeleted.edges = edgeDeleted.edges.filter((item) => item.id !== "e2");
  assert.deepEqual(diffCanvasToOps(graph, edgeDeleted, prefabs).ops, [
    { op: "delete_edge", id: "e2" },
  ]);

  const edgeAdded = structuredClone(scene);
  edgeAdded.edges.push({
    id: "new-edge",
    from: "src",
    to: "snk",
    kind: "required",
    enabled: true,
    animated: false,
  });
  const added = diffCanvasToOps(graph, edgeAdded, prefabs).ops;
  assert.equal(added.length, 1);
  assert.equal(added[0].op, "add_edge");
  if (added[0].op === "add_edge") assert.equal(added[0].edge.id, "new-edge");

  const nodeAdded = structuredClone(scene);
  const newbie: CanvasNode = {
    uid: "newbie",
    label: "检索器",
    primitive: "worker",
    prefabId: "builtin:reader",
    x: 0,
    y: 0,
    w: 220,
    h: 96,
    execMode: "active",
    lifecycle: "active",
    staleStatus: "empty",
    staleReasons: [],
    overrideCount: 0,
    prefabOutdated: false,
    pinned: false,
  };
  nodeAdded.nodes.push(newbie);
  assert.deepEqual(diffCanvasToOps(graph, nodeAdded, prefabs).ops, [
    { op: "instantiate_prefab", uid: "newbie", prefabId: "builtin:reader" },
  ]);
});
