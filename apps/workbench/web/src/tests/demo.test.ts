import { test } from "node:test";
import assert from "node:assert/strict";
import { DemoDaemon, DemoRpcError } from "../api/demo-daemon.ts";
import type { BlackboardEntry, Branch, CopilotProposal, GateRequest, GraphApplyResult, GraphSummary, SlotEntry, SlotMeta, Topology } from "../types.ts";

test("DemoDaemon：离线模式全闭环（多图 / 编辑 / 留档 / Pin / Fork / Run / Gate / Copilot）", async () => {
  const demo = new DemoDaemon();
  const graphs = await demo.rpc<GraphSummary[]>("workspace.list_graphs");
  assert.ok(graphs.length >= 2);
  const main = graphs.find((g) => g.graphId === "engineering-line");
  assert.ok(main);

  const loaded = await demo.rpc<{ graph: Topology; layout: { nodes: Record<string, unknown> }; versions: Array<{ version: number }> }>("graph.load", { graphId: "engineering-line" });
  assert.equal(loaded.graph.version, 7);
  assert.ok(Object.keys(loaded.graph.nodes).length >= 5);
  assert.ok(loaded.layout.nodes.n_engineer);

  const prefabs = await demo.rpc<Array<{ id: string }>>("prefab.list");
  assert.equal(prefabs.length, 15);
  assert.ok(prefabs.some((p) => p.id === "builtin:trigger-schedule"));
  assert.ok(prefabs.some((p) => p.id === "builtin:trigger-file-watch"));
  assert.ok(prefabs.some((p) => p.id === "builtin:trigger-webhook"));

  const applied = await demo.rpc<GraphApplyResult>("graph.apply", {
    graphId: "engineering-line",
    baseVersion: 7,
    idempotencyKey: "k1",
    ops: [{ op: "instantiate_prefab", uid: "n_script", prefabId: "builtin:script-test" }],
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.version, 8);
  assert.ok(applied.graph?.nodes.n_script);

  await assert.rejects(
    () => demo.rpc("graph.apply", { graphId: "engineering-line", baseVersion: 7, idempotencyKey: "k2", ops: [] }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 409 && err.domainCode === "GRAPH_VERSION_CONFLICT",
  );

  const staleness = await demo.rpc<Record<string, { status: string }>>("archive.staleness", { graphId: "engineering-line" });
  assert.equal(staleness.n_engineer?.status, "stale");

  const entries = await demo.rpc<SlotEntry[]>("archive.list_entries", { graphId: "engineering-line", nodeUid: "n_engineer" });
  assert.equal(entries.length, 3);
  assert.equal(entries[2]?.assurance, "attested");

  await demo.rpc("archive.pin", { graphId: "engineering-line", nodeUid: "n_engineer", sourceEntry: 3, payload: { content: "pinned" }, note: "人工" });
  const slot = await demo.rpc<SlotMeta>("archive.get_slot", { graphId: "engineering-line", nodeUid: "n_engineer" });
  assert.equal(slot.pin?.pinned, true);
  assert.equal(slot.pin?.note, "人工");

  const plan = await demo.rpc<{ nodesToExecute: string[]; savedUsdEstimate: number }>("archive.plan_partial", { graphId: "engineering-line", target: { mode: "replay_from_node", nodeUid: "n_engineer" } });
  assert.ok(plan.nodesToExecute.length > 0);
  assert.ok((plan.savedUsdEstimate ?? 0) > 0);

  const branch = await demo.rpc<Branch>("branch.fork", { graphId: "engineering-line", fromBranchId: "main", atNodeUid: "n_engineer", name: "try" });
  assert.ok(branch.id.startsWith("br-"));
  const branchList = await demo.rpc<{ activeBranchId: string; branches: Branch[] }>("branch.list", { graphId: "engineering-line" });
  assert.ok(branchList.branches.some((b) => b.id === branch.id));

  const diff = await demo.rpc<{ nodeDiffs: Array<{ nodeUid: string }> }>("branch.diff", { graphId: "engineering-line", branchA: "main", branchB: branch.id });
  assert.ok(diff.nodeDiffs.length > 0);

  const pending = await demo.rpc<GateRequest[]>("supervise.pending");
  assert.ok(pending.length >= 1);
  await demo.rpc("supervise.answer_gate", { gateId: pending[0]!.id, action: "edit_and_approve", editedPayload: "25m" });
  assert.equal((await demo.rpc<GateRequest[]>("supervise.pending")).length, 0);

  const started = await demo.rpc<{ runId: string }>("run.start", { graphId: "engineering-line", branchId: "main", target: { mode: "full" } });
  const run = await demo.rpc<{ runId: string; status: string; nodes: Array<{ nodeUid: string }> }>("run.view", { runId: started.runId });
  assert.equal(run.runId, started.runId);
  assert.ok(run.nodes.length > 0);

  const proposal = await demo.rpc<CopilotProposal>("copilot.propose", { graphId: "engineering-line", prompt: "加测试脚本" });
  assert.ok(proposal.ops.length > 0);
  assert.ok(proposal.diagnostics.length > 0);

  const write = await demo.rpc<{ version: number }>("blackboard.write", { graphId: "engineering-line", key: "spec", value: "新规范" });
  assert.equal(write.version, 5);
  const board = await demo.rpc<Record<string, BlackboardEntry>>("blackboard.read", { graphId: "engineering-line" });
  assert.equal(board.spec?.value, "新规范");

  const created = await demo.rpc<{ graphId: string }>("workspace.create_graph", { graphId: "brand-new", name: "新图" });
  assert.equal(created.graphId, "brand-new");
  assert.ok((await demo.rpc<GraphSummary[]>("workspace.list_graphs")).some((g) => g.graphId === "brand-new"));

  const debug = await demo.rpc<{ branch: Branch }>("run.debug_in_editor", { sourceRunId: started.runId, focusNodeUid: "n_inspector" });
  assert.ok(debug.branch.id.startsWith("debug-"));
});

test("DemoDaemon.subscribeRun：内存 SSE 按 seq 推送，可关闭", async () => {
  const demo = new DemoDaemon();
  const started = await demo.rpc<{ runId: string }>("run.start", { graphId: "engineering-line", branchId: "main", target: { mode: "full" } });
  const events: number[] = [];
  const first = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("SSE 超时")), 1200);
    const sub = demo.subscribeRun(started.runId, (event) => {
      events.push(event.seq);
      if (events.length >= 1) {
        clearTimeout(timer);
        sub.close();
        resolve();
      }
    }, { afterSeq: 0 });
  });
  await first;
  assert.deepEqual(events, [1]);
});

test("DemoDaemon graph.restore_version：追加版本 / 409 / 幂等 / 404", async () => {
  const demo = new DemoDaemon();
  const applied = await demo.rpc<GraphApplyResult>("graph.apply", {
    graphId: "engineering-line",
    baseVersion: 7,
    idempotencyKey: "k-new",
    ops: [{ op: "instantiate_prefab", uid: "n_script", prefabId: "builtin:script-test" }],
  });
  assert.equal(applied.version, 8);

  await assert.rejects(
    () => demo.rpc("graph.restore_version", { graphId: "engineering-line", baseVersion: 7, targetVersion: 7, idempotencyKey: "k-stale" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 409 && err.domainCode === "GRAPH_VERSION_CONFLICT",
  );

  const restored = await demo.rpc<{ ok: boolean; version: number; restoredFrom: number; graph: Topology; deduplicated: boolean }>(
    "graph.restore_version",
    { graphId: "engineering-line", baseVersion: 8, targetVersion: 7, idempotencyKey: "k-restore", message: "回到 v7" },
  );
  assert.equal(restored.ok, true);
  assert.equal(restored.version, 9);
  assert.equal(restored.restoredFrom, 7);
  assert.equal(restored.deduplicated, false);
  assert.equal(restored.graph.nodes.n_script, undefined, "恢复后不得保留 v8 新增节点");
  assert.equal(restored.graph.version, 9);

  const replay = await demo.rpc<{ version: number; deduplicated: boolean }>("graph.restore_version", {
    graphId: "engineering-line",
    baseVersion: 9,
    targetVersion: 7,
    idempotencyKey: "k-restore",
  });
  assert.equal(replay.version, 9);
  assert.equal(replay.deduplicated, true);

  await assert.rejects(
    () => demo.rpc("graph.restore_version", { graphId: "engineering-line", baseVersion: 9, targetVersion: 999, idempotencyKey: "k-404" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 404,
  );
  await assert.rejects(
    () => demo.rpc("graph.restore_version", { graphId: "engineering-line", baseVersion: 9, targetVersion: -1, idempotencyKey: "k-bad" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
});

test("DemoDaemon prefab.save_from_instance：真 Variant / ws 校验 / 重名 409", async () => {
  const demo = new DemoDaemon();
  const variant = await demo.rpc<{ id: string; extendsPrefabId?: string; defaults: Record<string, unknown> }>(
    "prefab.save_from_instance",
    {
      prefabId: "builtin:engineer",
      newPrefabId: "ws:eng-strict",
      name: "严格工程师",
      description: "增量变体",
      asVariant: true,
      overrides: { model: "claude-sonnet-5-5" },
    },
  );
  assert.equal(variant.id, "ws:eng-strict");
  assert.equal(variant.extendsPrefabId, "builtin:engineer");
  assert.deepEqual(variant.defaults, { model: "claude-sonnet-5-5" }, "Variant 仅存增量");

  const standalone = await demo.rpc<{ extendsPrefabId?: string; defaults: Record<string, unknown> }>(
    "prefab.save_from_instance",
    { prefabId: "builtin:engineer", newPrefabId: "ws:eng-solo", name: "独立件", overrides: { model: "x" } },
  );
  assert.equal(standalone.extendsPrefabId, undefined);
  assert.equal(standalone.defaults.model, "x");
  assert.ok(standalone.defaults.tools, "独立件应合并源预制件完整配置");

  await assert.rejects(
    () => demo.rpc("prefab.save_from_instance", { prefabId: "builtin:engineer", newPrefabId: "ws:eng-strict" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 409 && err.domainCode === "ALREADY_EXISTS",
  );
  await assert.rejects(
    () => demo.rpc("prefab.save_from_instance", { prefabId: "builtin:engineer", newPrefabId: "bad-id" }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
});

test("DemoDaemon rebind_node_prefab：同类重绑清重合 overrides / 跨原语 422 / Unpack", async () => {
  const demo = new DemoDaemon();
  await demo.rpc("prefab.save_from_instance", {
    prefabId: "builtin:engineer",
    newPrefabId: "ws:eng-strict",
    name: "严格工程师",
    asVariant: true,
    overrides: { model: "claude-sonnet-5-5" },
  });

  const rebound = await demo.rpc<GraphApplyResult>("graph.apply", {
    graphId: "engineering-line",
    baseVersion: 7,
    idempotencyKey: "k-rebind",
    ops: [{ op: "rebind_node_prefab", uid: "n_engineer", prefabId: "ws:eng-strict", clearMatchingOverrides: true }],
  });
  assert.equal(rebound.ok, true);
  const node = rebound.graph!.nodes.n_engineer!;
  assert.equal(node.prefabId, "ws:eng-strict");
  assert.equal(node.syncedPrefabVersion, 1);
  assert.equal("model" in node.overrides, false, "与目标 Variant 默认值重合的 model 必须被清理");
  assert.equal(node.overrides.persona, "按计划实现并跑测试", "不重合字段保留");

  await assert.rejects(
    () => demo.rpc("graph.apply", {
      graphId: "engineering-line",
      baseVersion: 8,
      idempotencyKey: "k-cross",
      ops: [{ op: "rebind_node_prefab", uid: "n_engineer", prefabId: "builtin:inspector" }],
    }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 422,
  );

  const unpacked = await demo.rpc<GraphApplyResult>("graph.apply", {
    graphId: "engineering-line",
    baseVersion: 8,
    idempotencyKey: "k-unpack",
    ops: [{ op: "rebind_node_prefab", uid: "n_engineer", prefabId: undefined }],
  });
  const unpackedNode = unpacked.graph!.nodes.n_engineer!;
  assert.equal(unpackedNode.prefabId, undefined);
  assert.equal(unpackedNode.overrides.persona, "按计划实现并跑测试");
  assert.equal(unpackedNode.overrides.toolMode, "readwrite");
});

test("DemoDaemon prefab.apply_from_instance：同步清理实例 overrides 并递增图版本", async () => {
  const demo = new DemoDaemon();
  await demo.rpc("prefab.save_from_instance", {
    prefabId: "builtin:engineer",
    newPrefabId: "ws:eng-strict",
    name: "严格工程师",
    asVariant: true,
    overrides: {},
  });
  const applied = await demo.rpc<{
    updatedPrefab: { id: string; version: number; defaults: Record<string, unknown> };
    updatedInstance: { prefabId?: string; syncedPrefabVersion?: number; overrides: Record<string, unknown> };
    syncedGraphVersion?: number;
  }>("prefab.apply_from_instance", {
    prefabId: "ws:eng-strict",
    graphId: "engineering-line",
    nodeUid: "n_engineer",
    overrides: { model: "claude-opus-5" },
    fields: ["model"],
  });
  assert.equal(applied.updatedPrefab.version, 2);
  assert.equal(applied.updatedPrefab.defaults.model, "claude-opus-5");
  assert.equal(applied.updatedInstance.syncedPrefabVersion, 2);
  assert.equal("model" in applied.updatedInstance.overrides, false, "实例蓝条必须清理");
  assert.equal(applied.syncedGraphVersion, 8);
  const loaded = await demo.rpc<{ graph: Topology }>("graph.load", { graphId: "engineering-line" });
  assert.equal(loaded.graph.nodes.n_engineer?.syncedPrefabVersion, 2);
  assert.equal(loaded.graph.version, 8);

  await assert.rejects(
    () => demo.rpc("prefab.apply_from_instance", { prefabId: "builtin:engineer", fields: ["model"], overrides: {} }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 422 && err.domainCode === "PREFAB_ERROR",
  );
});

test("DemoDaemon run.events：afterSeq 增量 + 丰富多步事件类型", async () => {
  const demo = new DemoDaemon();
  const started = await demo.rpc<{ runId: string }>("run.start", { graphId: "engineering-line" });
  const events = await demo.rpc<Array<{ seq: number; type: string }>>("run.events", { runId: started.runId, afterSeq: 0 });
  assert.deepEqual(events.map((event) => event.seq), [...events.map((event) => event.seq)].sort((a, b) => a - b));
  const types = new Set(events.map((event) => event.type));
  for (const type of [
    "run_started",
    "node_started",
    "node_completed",
    "node_rejected",
    "reject_reset",
    "gate_waiting",
    "blackboard_written",
    "artifact_written",
    "run_ended",
  ]) {
    assert.ok(types.has(type), `事件流应包含 ${type}`);
  }
  const tail = await demo.rpc<Array<{ seq: number }>>("run.events", { runId: started.runId, afterSeq: 12 });
  assert.ok(tail.every((event) => event.seq > 12));
});

test("DemoDaemon run.view(asOfSeq)：真实截断节点态 / 累计费用 / 黑板切片，字节幂等", async () => {
  const demo = new DemoDaemon();
  const started = await demo.rpc<{ runId: string }>("run.start", { graphId: "engineering-line" });

  const at8 = await demo.rpc<{
    status: string;
    asOfSeq: number;
    nodes: Array<{ nodeUid: string; status: string; latestEntry?: number; costUsd?: number }>;
    costSummary: { totalUsd: number };
    blackboardAtSeq?: Record<string, unknown>;
    artifacts: Array<{ path: string }>;
  }>("run.view", { runId: started.runId, asOfSeq: 8 });
  assert.equal(at8.asOfSeq, 8);
  assert.equal(at8.status, "running");
  const inspector = at8.nodes.find((node) => node.nodeUid === "n_inspector")!;
  assert.equal(inspector.status, "complete");
  assert.equal(inspector.latestEntry, 1);
  assert.equal(at8.nodes.find((node) => node.nodeUid === "n_sink")!.status, "idle");
  assert.equal(Math.round(at8.costSummary.totalUsd * 100) / 100, 0.32);
  assert.deepEqual(at8.blackboardAtSeq, {});

  const at12 = await demo.rpc<{ blackboardAtSeq?: Record<string, { value: unknown; version: number }>; artifacts: Array<{ path: string }> }>(
    "run.view",
    { runId: started.runId, asOfSeq: 12 },
  );
  assert.equal(at12.blackboardAtSeq?.issues?.version, 2);
  assert.ok(at12.artifacts.some((artifact) => artifact.path === "src/portcheck.ts"));

  const at16 = await demo.rpc<{ status: string; nodes: Array<{ nodeUid: string; status: string }> }>("run.view", {
    runId: started.runId,
    asOfSeq: 16,
  });
  assert.equal(at16.status, "waiting");
  assert.equal(at16.nodes.find((node) => node.nodeUid === "n_engineer")!.status, "waiting");

  const repeat = await demo.rpc<unknown>("run.view", { runId: started.runId, asOfSeq: 12 });
  assert.deepEqual(repeat, at12, "同一 (runId, asOfSeq) 必须字节级幂等");

  const plain = await demo.rpc<{ asOfSeq: number }>("run.view", { runId: started.runId });
  assert.equal(plain.asOfSeq, 8, "不传 asOfSeq 时保持旧行为（原 RunView）");

  await assert.rejects(
    () => demo.rpc("run.view", { runId: started.runId, asOfSeq: -1 }),
    (err: unknown) => err instanceof DemoRpcError && err.httpStatus === 400,
  );
});

test("DemoDaemon graph.apply：幂等键重放返回 deduplicated", async () => {
  const demo = new DemoDaemon();
  const ops = [{ op: "instantiate_prefab", uid: "n_script", prefabId: "builtin:script-test" }];
  const first = await demo.rpc<GraphApplyResult>("graph.apply", { graphId: "engineering-line", baseVersion: 7, idempotencyKey: "k-once", ops });
  assert.equal(first.version, 8);
  const replay = await demo.rpc<GraphApplyResult>("graph.apply", { graphId: "engineering-line", baseVersion: 7, idempotencyKey: "k-once", ops });
  assert.equal(replay.version, 8);
  assert.equal(replay.deduplicated, true);
});
