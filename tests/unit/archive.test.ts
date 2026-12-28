/**
 * @calcite/archive 单元测试：SlotArchiveStore + StalenessEngine。
 *
 * 使用纯内存 MockVcs（不依赖真实 Git）；覆盖：
 * - recordEntry 不可变递增 / 并发不撞号；
 * - 损坏 meta.json / 0001.json 抛 ArchiveCorruptError；
 * - pinSlot / unpinSlot 冻结与恢复；
 * - clearNodes 下游波及 + Pinned 保护 + 回滚最上游写节点快照；
 * - clearAll / forkBranch 会话隔离 / diffBranches / promoteBranch；
 * - StalenessEngine 白名单防误标脏 / 上游标脏传播 / Pin 阻断 / 黑板标脏；
 * - planPartialExecution 5 种模式。
 *
 * —— 小P（M2 · @calcite/archive）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ArchiveCorruptError,
  sha256Hex,
  type CompiledNodePlan,
  type EdgeDefV2,
  type EdgeKind,
  type ExecutionPlanV2,
  type FileDiffSummary,
  type MergeResult,
  type NodeConfig,
  type NodeExecMode,
  type NodePrimitive,
  type SlotEntryRecord,
  type StaleState,
  type StaleStatus,
  type WorktreeHandle,
  type WorkspaceVcsPort,
} from "@calcite/contract";
import { HASHED_CONFIG_KEYS, SlotArchiveStore, StalenessEngine } from "@calcite/archive";

// ─────────────────────────────────────────────────────────────
// 测试基座
// ─────────────────────────────────────────────────────────────

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-archive-"));
}

function slotPath(dir: string, graphId: string, branchId: string, nodeUid: string): string {
  return join(dir, ".calcite", "graphs", graphId, "archive", "branches", branchId, "slots", nodeUid);
}

function sessionFile(dir: string, graphId: string, branchId: string, nodeUid: string): string {
  return join(slotPath(dir, graphId, branchId, nodeUid), "session", "session.json");
}

function writeSession(dir: string, graphId: string, branchId: string, nodeUid: string, content: string): void {
  const file = sessionFile(dir, graphId, branchId, nodeUid);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
}

// ── 纯内存 MockVcs ───────────────────────────────────────────

class MockVcs implements WorkspaceVcsPort {
  readonly kind = "git" as const;
  readonly supportsParallelWriteIsolation = true;
  readonly restored: Array<{ snapRef: string; mode?: string }> = [];
  readonly diffCalls: Array<{ a: string; b: string; includePatch?: boolean }> = [];

  async isGitRepo(): Promise<boolean> {
    return true;
  }

  async captureSnapshot(): Promise<string> {
    return `snap-${Math.random().toString(36).slice(2, 10)}`;
  }

  async restoreSnapshot(
    _workspaceDir: string,
    snapRef: string,
    opts?: { mode?: "hard" | "backup_dirty_first" },
  ): Promise<{ backupSnapRef?: string }> {
    this.restored.push({ snapRef, mode: opts?.mode });
    return { backupSnapRef: "backup-snap" };
  }

  async diffSnapshots(
    _workspaceDir: string,
    snapA: string,
    snapB: string,
    opts?: { includePatch?: boolean },
  ): Promise<FileDiffSummary[]> {
    this.diffCalls.push({ a: snapA, b: snapB, includePatch: opts?.includePatch });
    return [{ path: "src/a.txt", status: "modified", additions: 1, deletions: 2 }];
  }

  async acquireWorktree(): Promise<WorktreeHandle> {
    throw new Error("MockVcs 不支持 acquireWorktree");
  }

  async mergeWorktree(): Promise<MergeResult> {
    throw new Error("MockVcs 不支持 mergeWorktree");
  }

  async releaseWorktree(): Promise<void> {}

  async pruneSnapshots(): Promise<{ pruned: number }> {
    return { pruned: 0 };
  }
}

// ── 计划与留档构造 ───────────────────────────────────────────

type TestNode = CompiledNodePlan & { syncedPrefabVersion?: number };

interface NodeSpec {
  uid: string;
  primitive?: NodePrimitive;
  execMode?: NodeExecMode;
  config?: Partial<NodeConfig>;
  prefabId?: string;
  syncedPrefabVersion?: number;
}

interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  kind?: EdgeKind;
  enabled?: boolean;
}

function makeConfig(patch: Partial<NodeConfig> = {}): NodeConfig {
  return {
    label: "节点",
    persona: "persona",
    toolMode: "readonly",
    tools: [],
    references: [],
    outputContract: { mode: "text" },
    joinPolicy: "AND",
    retry: { maxAttempts: 1, backoffMs: 10, retryOn: [] },
    blackboardReads: [],
    blackboardWrites: [],
    workspaceIsolation: "shared",
    snapshotBeforeRun: false,
    ...patch,
  };
}

function makeNode(spec: NodeSpec): TestNode {
  const primitive = spec.primitive ?? "worker";
  const config = makeConfig(spec.config);
  const node: TestNode = {
    uid: spec.uid,
    primitive,
    prefabId: spec.prefabId,
    execMode: spec.execMode ?? "active",
    config,
    configHash: StalenessEngine.computeConfigHash(config, primitive),
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
  if (spec.syncedPrefabVersion !== undefined) {
    node.syncedPrefabVersion = spec.syncedPrefabVersion;
  }
  return node;
}

function makePlan(nodes: NodeSpec[], edges: EdgeSpec[]): ExecutionPlanV2 {
  const nodeMap: Record<string, TestNode> = {};
  for (const spec of nodes) nodeMap[spec.uid] = makeNode(spec);
  const edgeMap: Record<string, EdgeDefV2> = {};
  for (const e of edges) {
    edgeMap[e.id] = {
      id: e.id,
      from: e.from,
      to: e.to,
      kind: e.kind ?? "required",
      enabled: e.enabled ?? true,
    };
  }
  const topoOrder = nodes.map((n) => n.uid);
  const forwardAdj: Record<string, string[]> = {};
  const reverseAdj: Record<string, string[]> = {};
  for (const uid of topoOrder) {
    forwardAdj[uid] = [];
    reverseAdj[uid] = [];
  }
  for (const edge of Object.values(edgeMap)) {
    forwardAdj[edge.from].push(edge.to);
    reverseAdj[edge.to].push(edge.from);
  }
  for (const uid of topoOrder) {
    const node = nodeMap[uid];
    for (const edge of Object.values(edgeMap)) {
      if (!edge.enabled) continue;
      if (edge.to === uid) node.incoming.push(edge.id);
      if (edge.from === uid) node.outgoing.push(edge.id);
    }
    node.barrierIncoming = node.incoming.filter((id) => {
      const edge = edgeMap[id];
      return edge.kind !== "reject" && edge.kind !== "error";
    });
  }
  return {
    graphId: "g1",
    version: 1,
    maxLoopCount: 3,
    blackboard: {},
    nodes: nodeMap,
    edges: edgeMap,
    topoOrder,
    reverseAdj,
    forwardAdj,
    exclusiveBranchNodes: {},
  };
}

let ts = 1;

/** 留档补丁；deliveredByEdge 为 P0-02 运行期投递载荷（contract 待补可选字段）。 */
type RecordPatch = Partial<SlotEntryRecord> & {
  deliveredByEdge?: Record<string, { content: string; hash: string }>;
};

function makeRecord(
  plan: ExecutionPlanV2,
  nodeUid: string,
  patch: RecordPatch = {},
): Omit<SlotEntryRecord, "entry"> {
  return {
    runId: "run-1",
    branchId: "main",
    nodeUid,
    timestamp: ts++,
    status: "completed",
    inputsByEdge: {},
    blackboardReadVersions: {},
    inputHash: "input-hash",
    configHash: plan.nodes[nodeUid].configHash,
    output: { content: `out-${nodeUid}` },
    artifactRefs: [],
    toolTraceIds: [],
    assurance: "recorded",
    ...patch,
  };
}

function state(nodeUid: string, status: StaleStatus): StaleState {
  return { nodeUid, status, reasons: [] };
}

function linearPlan(): ExecutionPlanV2 {
  return makePlan(
    [{ uid: "A" }, { uid: "B" }, { uid: "C" }, { uid: "D" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
      { id: "eCD", from: "C", to: "D" },
    ],
  );
}

// ─────────────────────────────────────────────────────────────
// 1. recordEntry
// ─────────────────────────────────────────────────────────────

test("recordEntry：不可变递增，先写记录再切指针", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();

  const r1 = await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "v1" } }));
  const r2 = await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "v2" } }));
  assert.equal(r1.entry, 1);
  assert.equal(r2.entry, 2);
  assert.equal(store.getEntry("g1", "main", "A", 1)!.output.content, "v1", "旧条目不可被篡改");
  assert.equal(store.getEntry("g1", "main", "A", 2)!.output.content, "v2");
  assert.equal(store.getSlotMeta("g1", "main", "A").latestEntry, 2);
  assert.equal(store.getSlotMeta("g1", "main", "A").entryCount, 2);
  assert.deepEqual(store.listEntries("g1", "main", "A").map((r) => r.entry), [1, 2]);
  assert.deepEqual(store.listEntries("g1", "main", "A", { fromEntry: 2 }).map((r) => r.entry), [2]);
  assert.deepEqual(store.listEntries("g1", "main", "A", { limit: 1 }).map((r) => r.entry), [1]);

  // 并发写同一槽位：严格分配 3..12，绝不撞号。
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: `c${i}` } })),
    ),
  );
  const entries = results.map((r) => r.entry).sort((a, b) => a - b);
  assert.deepEqual(entries, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(store.getSlotMeta("g1", "main", "A").entryCount, 12);
  assert.equal(store.getSlotMeta("g1", "main", "A").latestEntry, 12);

  rmSync(dir, { recursive: true, force: true });
});

test("invalidateSlot：rework 撤回 latestEntry 但保留历史，reconcile 不复活旧指针", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "被拒文本" } }));

  const invalidated = await store.invalidateSlot("g1", "main", "A", { reason: "rework：产物不完整" });
  assert.equal(invalidated.invalidatedEntry, 1);
  assert.equal(store.getSlotMeta("g1", "main", "A").latestEntry, undefined,
    "返工后槽位必须是空槽位，run_to_node 不得复用被拒产物");
  assert.deepEqual(store.listEntries("g1", "main", "A").map((r) => r.entry), [1],
    "历史条目仍保留供审计");
  const metaFile = join(slotPath(dir, "g1", "main", "A"), "meta.json");
  const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
    invalidatedAt?: number; invalidatedReason?: string; latestEntry?: number;
  };
  assert.equal(typeof meta.invalidatedAt, "number");
  assert.equal(meta.invalidatedReason, "rework：产物不完整");
  assert.equal(meta.latestEntry, undefined);

  // 重启恢复不得把 entries 末尾重新指回 latest。
  store.reconcileSlotMeta("g1", "main", "A");
  assert.equal(store.getSlotMeta("g1", "main", "A").latestEntry, undefined);

  // 新留档写入后编号继续单调递增，失效标记自动解除。
  const fresh = await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "重做产物" } }));
  assert.equal(fresh.entry, 2);
  assert.equal(store.getSlotMeta("g1", "main", "A").latestEntry, 2);
  const after = JSON.parse(readFileSync(metaFile, "utf8")) as { invalidatedAt?: number };
  assert.equal(after.invalidatedAt, undefined);

  rmSync(dir, { recursive: true, force: true });
});

test("recordEntry：非法 ID / 记录字段 fail-loud", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  await assert.rejects(
    () => store.recordEntry("..", "main", makeRecord(plan, "A")),
    /不安全的\s*graphId/,
  );
  await assert.rejects(
    () => store.recordEntry("g1", "main", makeRecord(plan, "A", { status: "weird" as never })),
    /record.status 非法/,
  );
  await assert.rejects(
    () => store.recordEntry("g1", "other", makeRecord(plan, "A")),
    /与目标分支.*不一致/,
  );
  rmSync(dir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────
// 2. 损坏留档
// ─────────────────────────────────────────────────────────────

test("损坏 meta.json / 0001.json：立刻 ArchiveCorruptError，绝不静默重编号", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const meta = join(slotPath(dir, "g1", "main", "A"), "meta.json");

  mkdirSync(dirname(meta), { recursive: true });
  writeFileSync(meta, "{bad json", "utf8");
  assert.throws(
    () => store.getSlotMeta("g1", "main", "A"),
    (err: unknown) => err instanceof ArchiveCorruptError && err.code === "STORAGE_CORRUPT",
  );
  assert.throws(() => store.getSlotMeta("g1", "main", "A"), /留档文件损坏/);

  rmSync(dirname(meta), { recursive: true, force: true });
  const entry = join(slotPath(dir, "g1", "main", "A"), "entries", "0001.json");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "not json", "utf8");
  writeFileSync(meta, JSON.stringify({ nodeUid: "A", nextEntry: 2, latestEntry: 1 }, null, 2), "utf8");
  assert.throws(
    () => store.getEntry("g1", "main", "A", 1),
    (err: unknown) => err instanceof ArchiveCorruptError && err.data?.filePath === entry,
  );
  assert.throws(() => store.listEntries("g1", "main", "A"), ArchiveCorruptError);

  rmSync(dir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────
// 3. Pin / unpin
// ─────────────────────────────────────────────────────────────

test("pinSlot / unpinSlot：冻结不删历史，取消后恢复 latestEntry", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "v1" } }));
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "v2" } }));

  const pin = await store.pinSlot("g1", "main", "A", {
    sourceEntry: 1,
    payload: { content: "手工改写", verdict: "PASS" },
    note: "debug",
  });
  assert.equal(pin.pinned, true);
  assert.equal(pin.sourceEntry, 1);
  assert.equal(pin.payload.content, "手工改写");
  assert.equal(store.getSlotMeta("g1", "main", "A").pin?.pinned, true);
  assert.equal(store.getEntry("g1", "main", "A", 1)!.output.content, "v1", "Pin 不删除旧 entries");

  await store.unpinSlot("g1", "main", "A");
  assert.equal(store.getSlotMeta("g1", "main", "A").pin, undefined);
  assert.equal(store.getSlotMeta("g1", "main", "A").latestEntry, 2, "恢复指向原本 latestEntry");

  assert.throws(
    () => store.pinSlot("g1", "main", "A", { sourceEntry: 99, payload: { content: "x" } }),
    /来源留档不存在/,
  );
  assert.throws(() => store.unpinSlot("g1", "main", "A"), /未处于 Pin 状态/);

  rmSync(dir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────
// 4. clearNodes
// ─────────────────────────────────────────────────────────────

test("clearNodes：下游波及 + Pinned 保护 + 回滚最上游写节点快照 + 清会话", async () => {
  const dir = tmp();
  const vcs = new MockVcs();
  const store = new SlotArchiveStore({ workspaceDir: dir, vcs });
  const plan = linearPlan();
  for (const uid of ["A", "B", "C", "D"]) {
    await store.recordEntry("g1", "main", makeRecord(plan, uid, {
      workspaceSnapBefore: uid === "B" ? "snapB" : uid === "C" ? "snapC" : undefined,
      workspaceSnapAfter: `after-${uid}`,
    }));
    writeSession(dir, "g1", "main", uid, `session-${uid}`);
  }
  await store.pinSlot("g1", "main", "D", { payload: { content: "pinned-D" } });

  const report = await store.clearNodes("g1", "main", ["B"], plan, {
    includeDownstream: true,
    clearSessions: true,
    rollbackWorkspace: true,
  });

  assert.deepEqual(report.clearedNodeUids, ["B", "C"]);
  assert.deepEqual(report.skippedPinnedUids, ["D"]);
  assert.equal(report.clearedEntryCount, 2);
  assert.equal(report.rolledBackToSnap, "snapB", "回滚到最上游写节点 B 的 snapBefore");
  assert.deepEqual(
    vcs.restored.map((r) => ({ snapRef: r.snapRef, mode: r.mode })),
    [{ snapRef: "snapB", mode: "backup_dirty_first" }],
  );

  for (const uid of ["B", "C"]) {
    assert.equal(store.getSlotMeta("g1", "main", uid).latestEntry, undefined);
    assert.equal(store.getSlotMeta("g1", "main", uid).entryCount, 0);
    assert.equal(existsSync(join(slotPath(dir, "g1", "main", uid), "session")), false, "会话已清");
  }
  assert.equal(store.getSlotMeta("g1", "main", "D").entryCount, 1, "Pinned 节点未被清空");
  assert.equal(existsSync(join(slotPath(dir, "g1", "main", "D"), "session")), true);

  rmSync(dir, { recursive: true, force: true });
});

test("clearNodes：Pinned 在 BFS 阶段阻断下游穿透", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  for (const uid of ["A", "B", "C", "D"]) {
    await store.recordEntry("g1", "main", makeRecord(plan, uid));
  }
  await store.pinSlot("g1", "main", "C", { payload: { content: "pin-C" } });

  const report = await store.clearNodes("g1", "main", ["B"], plan, {
    includeDownstream: true,
    clearSessions: false,
  });
  assert.deepEqual(report.clearedNodeUids, ["B"], "Pin 的 C 阻断，D 不受波及");
  assert.deepEqual(report.skippedPinnedUids, ["C"]);
  assert.equal(store.getSlotMeta("g1", "main", "D").entryCount, 1);

  // preservePinned=false 时强制穿透。
  const report2 = await store.clearNodes("g1", "main", ["C"], plan, {
    includeDownstream: true,
    clearSessions: false,
    preservePinned: false,
  });
  assert.deepEqual(report2.clearedNodeUids, ["C", "D"]);
  assert.deepEqual(report2.skippedPinnedUids, []);

  rmSync(dir, { recursive: true, force: true });
});

test("clearAll：全图清空 + Pinned 保护 + 黑板重置", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  for (const uid of ["A", "B"]) {
    await store.recordEntry("g1", "main", makeRecord(plan, uid));
  }
  await store.pinSlot("g1", "main", "B", { payload: { content: "pin-B" } });
  await store.writeBlackboard("g1", "main", "spec", "v1", "tester");

  const report = await store.clearAll("g1", "main", { clearSessions: true });
  assert.deepEqual(report.clearedNodeUids, ["A"]);
  assert.deepEqual(report.skippedPinnedUids, ["B"]);
  assert.equal(report.clearedEntryCount, 1);
  assert.deepEqual(store.readBlackboard("g1", "main"), {}, "全图清理重置黑板");

  rmSync(dir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────
// 5. forkBranch / diff / promote
// ─────────────────────────────────────────────────────────────

test("forkBranch：克隆上游留档 + 独立会话隔离 + 下游留空，不污染主分支", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "a1" } }));
  await store.recordEntry("g1", "main", makeRecord(plan, "B", { output: { content: "b1" } }));
  await store.recordEntry("g1", "main", makeRecord(plan, "B", { output: { content: "b2" } }));
  writeSession(dir, "g1", "main", "B", "main-session");

  const forked = await store.forkBranch("g1", {
    fromBranchId: "main",
    atNodeUid: "B",
    atEntry: 1,
    name: "debug-1",
    plan,
  });
  assert.match(forked.id, /^br-/);
  assert.equal(forked.parentBranchId, "main");
  assert.equal(forked.forkedAtNodeUid, "B");
  assert.equal(forked.forkedAtEntry, 1);

  const branches = store.listBranches("g1");
  assert.equal(branches.activeBranchId, "main", "fork 不强制切换 active");
  assert.ok(branches.branches.some((b) => b.id === forked.id));

  // 上游留档克隆到 entry 1 为止。
  assert.equal(store.getSlotMeta("g1", forked.id, "B").latestEntry, 1);
  assert.equal(store.getEntry("g1", forked.id, "B", 1)!.output.content, "b1");
  assert.equal(store.getSlotMeta("g1", forked.id, "A").entryCount, 1);
  // 下游保持空槽位。
  assert.equal(store.getSlotMeta("g1", forked.id, "C").latestEntry, undefined);
  assert.equal(store.getSlotMeta("g1", forked.id, "D").entryCount, 0);

  // 会话独立拷贝：改新分支不污染主分支。
  assert.equal(existsSync(sessionFile(dir, "g1", forked.id, "B")), true);
  writeSession(dir, "g1", forked.id, "B", "branch-session");
  assert.equal(store.getEntry("g1", "main", "B", 1)!.output.content, "b1", "主分支留档不受影响");

  // 新分支继续跑不影响主分支。
  await store.recordEntry("g1", forked.id, makeRecord(plan, "C", { branchId: forked.id }));
  assert.equal(store.getSlotMeta("g1", forked.id, "C").latestEntry, 1);
  assert.equal(store.getSlotMeta("g1", "main", "C").latestEntry, undefined);

  // 主分支会话文件未被新分支覆盖。
  assert.equal(readFileSync(sessionFile(dir, "g1", "main", "B"), "utf8"), "main-session");

  rmSync(dir, { recursive: true, force: true });
});

test("diffBranches + promoteBranch：产出/费用/文件差异与晋升回滚", async () => {
  const dir = tmp();
  const vcs = new MockVcs();
  const store = new SlotArchiveStore({ workspaceDir: dir, vcs });
  const plan = linearPlan();
  await store.recordEntry("g1", "main", makeRecord(plan, "A", {
    output: { content: "v1", verdict: "PASS" },
    cost: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, estimatedUsd: 1, durationMs: 1, model: "m" },
    workspaceSnapAfter: "snapA-main",
  }));
  const forked = await store.forkBranch("g1", {
    fromBranchId: "main",
    atNodeUid: "A",
    name: "ab",
    plan,
  });
  await store.recordEntry("g1", forked.id, makeRecord(plan, "A", {
    branchId: forked.id,
    output: { content: "v2", verdict: "REJECT" },
    cost: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, estimatedUsd: 2, durationMs: 1, model: "m" },
    workspaceSnapAfter: "snapA-br",
  }));

  const diff = await store.diffBranches("g1", "main", forked.id);
  assert.equal(diff.nodeDiffs.length >= 1, true);
  const a = diff.nodeDiffs.find((d) => d.nodeUid === "A")!;
  assert.equal(a.entryA, 1);
  assert.equal(a.entryB, 2);
  assert.equal(a.outputChanged, true);
  assert.equal(a.verdictA, "PASS");
  assert.equal(a.verdictB, "REJECT");
  assert.equal(a.costDeltaUsd, 1);
  assert.equal(a.workspaceFileDiffs.length, 1);
  assert.deepEqual(vcs.diffCalls[0], { a: "snapA-main", b: "snapA-br", includePatch: false });

  const promoted = await store.promoteBranch("g1", forked.id, { applyWorkspaceSnap: true });
  assert.equal(store.listBranches("g1").activeBranchId, forked.id);
  assert.equal(promoted.appliedSnapRef, "snapA-br");
  assert.ok(vcs.restored.some((r) => r.snapRef === "snapA-br"), "晋升同步工作区到分支最终快照");

  rmSync(dir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────
// 6. StalenessEngine 哈希与传播
// ─────────────────────────────────────────────────────────────

test("computeConfigHash：白名单机制，改 label/retry 不标脏，改 persona 标脏", () => {
  assert.ok(!HASHED_CONFIG_KEYS.includes("label" as never));
  assert.ok(!HASHED_CONFIG_KEYS.includes("retry" as never));

  const base = makeConfig({ label: "原标签", persona: "p1" });
  const renamed = makeConfig({ label: "新标签", persona: "p1" });
  const retryChanged = makeConfig({ label: "原标签", persona: "p1", retry: { maxAttempts: 9, backoffMs: 999, retryOn: ["timeout"] } });
  const personaChanged = makeConfig({ label: "原标签", persona: "p2" });

  assert.equal(
    StalenessEngine.computeConfigHash(base, "worker"),
    StalenessEngine.computeConfigHash(renamed, "worker"),
  );
  assert.equal(
    StalenessEngine.computeConfigHash(base, "worker"),
    StalenessEngine.computeConfigHash(retryChanged, "worker"),
  );
  assert.notEqual(
    StalenessEngine.computeConfigHash(base, "worker"),
    StalenessEngine.computeConfigHash(personaChanged, "worker"),
  );
});

test("computeInputHash：键序无关，内容与黑板版本参与哈希", () => {
  const a = StalenessEngine.computeInputHash(
    {
      e2: { fromNodeUid: "B", fromEntry: 1, edgeKind: "required", content: "x" },
      e1: { fromNodeUid: "A", fromEntry: 2, edgeKind: "required", content: "y" },
    },
    { spec: 1, rules: 3 },
  );
  const b = StalenessEngine.computeInputHash(
    {
      e1: { fromNodeUid: "A", fromEntry: 2, edgeKind: "required", content: "y" },
      e2: { fromNodeUid: "B", fromEntry: 1, edgeKind: "required", content: "x" },
    },
    { rules: 3, spec: 1 },
  );
  assert.equal(a, b);
  const c = StalenessEngine.computeInputHash(
    { e1: { fromNodeUid: "A", fromEntry: 2, edgeKind: "required", content: "z" } },
    { spec: 1 },
  );
  assert.notEqual(a, c);
  // 兼容 master plan 的 Record<edgeId, string> 形态（同内容同哈希、异内容异哈希）。
  const s1 = StalenessEngine.computeInputHash({ e1: "y", e2: "x" }, {});
  const s2 = StalenessEngine.computeInputHash({ e2: "x", e1: "y" }, {});
  assert.equal(s1, s2);
  const s3 = StalenessEngine.computeInputHash({ e1: "z" }, {});
  assert.notEqual(s1, s3);
});

test("evaluate：改纯展示字段不标脏，改上游提示词自动下游标脏", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const planV1 = makePlan(
    [{ uid: "A", config: { label: "原标签", persona: "p1" } }, { uid: "B" }, { uid: "C" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
    ],
  );
  await store.recordEntry("g1", "main", makeRecord(planV1, "A", { output: { content: "a1" } }));
  await store.recordEntry("g1", "main", makeRecord(planV1, "B", {
    inputsByEdge: { eAB: { fromNodeUid: "A", fromEntry: 1, edgeKind: "required", content: "a1" } },
    output: { content: "b1" },
  }));
  await store.recordEntry("g1", "main", makeRecord(planV1, "C", {
    inputsByEdge: { eBC: { fromNodeUid: "B", fromEntry: 1, edgeKind: "required", content: "b1" } },
  }));

  // 只改 label / retry：全部 fresh。
  const planUi = makePlan(
    [{ uid: "A", config: { label: "新标签", persona: "p1", retry: { maxAttempts: 5, backoffMs: 1, retryOn: [] } } }, { uid: "B" }, { uid: "C" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
    ],
  );
  let st = StalenessEngine.evaluate(planUi, store, "g1", "main");
  assert.equal(st.A.status, "fresh");
  assert.equal(st.B.status, "fresh");
  assert.equal(st.C.status, "fresh");

  // 改 A 的 persona：A stale，B/C 连带 stale。
  const planV2 = makePlan(
    [{ uid: "A", config: { label: "原标签", persona: "p2" } }, { uid: "B" }, { uid: "C" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
    ],
  );
  st = StalenessEngine.evaluate(planV2, store, "g1", "main");
  assert.equal(st.A.status, "stale");
  assert.ok(st.A.reasons.some((r) => r.code === "node_config_changed"));
  assert.equal(st.B.status, "stale");
  assert.ok(st.B.reasons.some((r) => r.code === "upstream_stale"));
  assert.equal(st.C.status, "stale");

  rmSync(dir, { recursive: true, force: true });
});

test("evaluate：Pin 阻断上游标脏传播，unpin 后恢复标脏", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const planV1 = makePlan(
    [{ uid: "A", config: { persona: "p1" } }, { uid: "B" }, { uid: "C" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
    ],
  );
  await store.recordEntry("g1", "main", makeRecord(planV1, "A", { output: { content: "a1" } }));
  await store.recordEntry("g1", "main", makeRecord(planV1, "B", {
    inputsByEdge: { eAB: { fromNodeUid: "A", fromEntry: 1, edgeKind: "required", content: "a1" } },
    output: { content: "b1" },
  }));
  await store.recordEntry("g1", "main", makeRecord(planV1, "C", {
    inputsByEdge: { eBC: { fromNodeUid: "B", fromEntry: 1, edgeKind: "required", content: "b1" } },
  }));

  const planV2 = makePlan(
    [{ uid: "A", config: { persona: "p2" } }, { uid: "B" }, { uid: "C" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
    ],
  );
  await store.pinSlot("g1", "main", "B", { payload: { content: "b1" } });
  let st = StalenessEngine.evaluate(planV2, store, "g1", "main");
  assert.equal(st.A.status, "stale");
  assert.equal(st.B.status, "pinned");
  assert.equal(st.C.status, "fresh", "Pin 阻断 A 的标脏，C 仍命中 Pin 内容");

  await store.unpinSlot("g1", "main", "B");
  st = StalenessEngine.evaluate(planV2, store, "g1", "main");
  assert.equal(st.B.status, "stale", "取消 Pin 后恢复标脏计算");
  assert.equal(st.C.status, "stale");

  rmSync(dir, { recursive: true, force: true });
});

test("evaluate：黑板版本变化标脏；mute/bypass/empty 状态正确", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = makePlan(
    [
      { uid: "A", config: { blackboardReads: ["spec"] } },
      { uid: "M", execMode: "mute" },
      { uid: "E" },
      { uid: "Y", execMode: "bypass" },
    ],
    [{ id: "eAY", from: "A", to: "Y" }],
  );
  await store.writeBlackboard("g1", "main", "spec", "v1", "tester");
  await store.recordEntry("g1", "main", makeRecord(plan, "A", {
    blackboardReadVersions: { spec: 1 },
  }));

  let st = StalenessEngine.evaluate(plan, store, "g1", "main");
  assert.equal(st.A.status, "fresh");
  assert.equal(st.M.status, "muted");
  assert.equal(st.E.status, "empty");
  assert.ok(st.E.reasons.some((r) => r.code === "never_executed"));
  assert.equal(st.Y.status, "bypassed");

  await store.writeBlackboard("g1", "main", "spec", "v2", "tester");
  st = StalenessEngine.evaluate(plan, store, "g1", "main");
  assert.equal(st.A.status, "stale");
  assert.ok(st.A.reasons.some((r) => r.code === "blackboard_changed" && r.sourceId === "spec"));
  assert.equal(st.Y.status, "bypassed");
  assert.ok(st.Y.reasons.some((r) => r.code === "upstream_stale"), "bypass 透传上游标脏");

  rmSync(dir, { recursive: true, force: true });
});

test("evaluate：prefab_updated 检测", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = makePlan([{ uid: "A", prefabId: "ws:eng", syncedPrefabVersion: 1 }], []);
  await store.recordEntry("g1", "main", makeRecord(plan, "A"));
  const st = StalenessEngine.evaluate(plan, store, "g1", "main", {
    prefabVersions: { "ws:eng": 2 },
  });
  assert.equal(st.A.status, "stale");
  assert.ok(st.A.reasons.some((r) => r.code === "prefab_updated" && r.sourceId === "ws:eng"));
  rmSync(dir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────
// 7. planPartialExecution 5 种模式
// ─────────────────────────────────────────────────────────────

test("planPartialExecution：full 全量重跑", () => {
  const plan = linearPlan();
  const staleness: Record<string, StaleState> = {
    A: state("A", "fresh"),
    B: state("B", "muted"),
    C: state("C", "pinned"),
    D: state("D", "fresh"),
  };
  const p = StalenessEngine.planPartialExecution(plan, staleness, { mode: "full" }, null as never, "g1", "main");
  assert.deepEqual(p.nodesToExecute, ["A", "D"]);
  assert.deepEqual(p.nodesReusedFromSlot, ["C"]);
  assert.deepEqual(p.nodesPruned, ["B"]);
  assert.equal(p.rollbackSnapRef, undefined);
});

test("planPartialExecution：dirty_only 只跑 empty/stale + 连带下游", () => {
  const plan = linearPlan();
  const staleness: Record<string, StaleState> = {
    A: state("A", "fresh"),
    B: state("B", "stale"),
    C: state("C", "pinned"),
    D: state("D", "fresh"),
  };
  const p = StalenessEngine.planPartialExecution(plan, staleness, { mode: "dirty_only" }, null as never, "g1", "main");
  assert.deepEqual(p.nodesToExecute, ["B"], "B 重跑；C 被 Pin 阻断，D 无需连带");
  assert.deepEqual(p.nodesReusedFromSlot, ["A", "C", "D"]);
  assert.deepEqual(p.nodesPruned, []);
});

test("planPartialExecution：replay_from_node 下游重做 + 回滚快照回溯", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { workspaceSnapBefore: "snapA" }));
  await store.recordEntry("g1", "main", makeRecord(plan, "B"));
  const staleness: Record<string, StaleState> = {
    A: state("A", "fresh"),
    B: state("B", "stale"),
    C: state("C", "fresh"),
    D: state("D", "fresh"),
  };
  const p = StalenessEngine.planPartialExecution(
    plan,
    staleness,
    { mode: "replay_from_node", nodeUid: "B", rollbackWorkspace: true },
    store,
    "g1",
    "main",
  );
  assert.deepEqual(p.nodesToExecute, ["B", "C", "D"]);
  assert.deepEqual(p.nodesReusedFromSlot, ["A"]);
  assert.equal(p.rollbackSnapRef, "snapA", "B 无快照，回溯到最近祖先写节点 A");

  // B 自身有快照时优先用 B。
  await store.recordEntry("g1", "main", makeRecord(plan, "B", { workspaceSnapBefore: "snapB" }));
  const p2 = StalenessEngine.planPartialExecution(
    plan,
    staleness,
    { mode: "replay_from_node", nodeUid: "B", rollbackWorkspace: true },
    store,
    "g1",
    "main",
  );
  assert.equal(p2.rollbackSnapRef, "snapB");
  rmSync(dir, { recursive: true, force: true });
});

test("planPartialExecution：run_single_node 复用上游 + missing_upstream_slot 报错", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  await store.recordEntry("g1", "main", makeRecord(plan, "A"));
  await store.recordEntry("g1", "main", makeRecord(plan, "B"));
  await store.recordEntry("g1", "main", makeRecord(plan, "C", { workspaceSnapBefore: "snapC" }));
  const staleness: Record<string, StaleState> = {
    A: state("A", "fresh"),
    B: state("B", "fresh"),
    C: state("C", "fresh"),
    D: state("D", "fresh"),
  };
  const p = StalenessEngine.planPartialExecution(
    plan,
    staleness,
    { mode: "run_single_node", nodeUid: "C" },
    store,
    "g1",
    "main",
  );
  assert.deepEqual(p.nodesToExecute, ["C"]);
  assert.deepEqual(p.nodesReusedFromSlot, ["B"], "仅直接上游复用");
  assert.equal(p.rollbackSnapRef, "snapC");

  // 治理受管运行显式 rollbackWorkspace=false：不得自动回滚抹除其它步骤产物。
  const pNoRollback = StalenessEngine.planPartialExecution(
    plan,
    staleness,
    { mode: "run_single_node", nodeUid: "C", rollbackWorkspace: false },
    store,
    "g1",
    "main",
  );
  assert.equal(pNoRollback.rollbackSnapRef, undefined, "显式关闭回滚时不得返回 rollbackSnapRef");

  // A 无留档时跑 B 必须报错。
  const dir2 = tmp();
  const store2 = new SlotArchiveStore({ workspaceDir: dir2 });
  const staleness2: Record<string, StaleState> = {
    A: state("A", "empty"),
    B: state("B", "fresh"),
    C: state("C", "fresh"),
    D: state("D", "fresh"),
  };
  assert.throws(
    () =>
      StalenessEngine.planPartialExecution(
        plan,
        staleness2,
        { mode: "run_single_node", nodeUid: "B" },
        store2,
        "g1",
        "main",
      ),
    /missing_upstream_slot/,
  );
  rmSync(dir, { recursive: true, force: true });
  rmSync(dir2, { recursive: true, force: true });
});

test("planPartialExecution：run_to_node 惰性裁剪", () => {
  const plan = linearPlan();
  const staleness: Record<string, StaleState> = {
    A: state("A", "fresh"),
    B: state("B", "stale"),
    C: state("C", "fresh"),
    D: state("D", "fresh"),
  };
  const p = StalenessEngine.planPartialExecution(plan, staleness, { mode: "run_to_node", nodeUid: "D" }, null as never, "g1", "main");
  assert.deepEqual(p.nodesToExecute, ["B"]);
  assert.deepEqual(p.nodesReusedFromSlot, ["A", "C", "D"]);
  assert.deepEqual(p.nodesPruned, []);
});

// ─────────────────────────────────────────────────────────────
// 8. 红队 P0/P1 补洞
// ─────────────────────────────────────────────────────────────

test("P0-02：judge PASS / Pin / Bypass 真实投递载荷稳定 fresh，不假标脏", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = makePlan(
    [
      { uid: "A" },
      { uid: "J", primitive: "judge" },
      { uid: "Y", execMode: "bypass" },
      { uid: "C" },
    ],
    [
      { id: "eAJ", from: "A", to: "J" },
      { id: "eJC", from: "J", to: "C" },
      { id: "eAY", from: "A", to: "Y" },
      { id: "eYC", from: "Y", to: "C" },
    ],
  );
  const upstream = "上游被验收产出";
  const deliveredHash = sha256Hex(upstream);
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: upstream } }));
  await store.recordEntry(
    "g1",
    "main",
    makeRecord(plan, "J", {
      inputsByEdge: { eAJ: { fromNodeUid: "A", fromEntry: 1, edgeKind: "required", content: upstream } },
      output: { content: "评审话术（非投递载荷）" },
      deliveredByEdge: { eJC: { content: upstream, hash: deliveredHash } },
    }),
  );
  await store.recordEntry(
    "g1",
    "main",
    makeRecord(plan, "Y", {
      output: { content: upstream },
      deliveredByEdge: { eYC: { content: upstream, hash: deliveredHash } },
    }),
  );
  await store.recordEntry(
    "g1",
    "main",
    makeRecord(plan, "C", {
      inputsByEdge: {
        eJC: { fromNodeUid: "J", fromEntry: 1, edgeKind: "required", content: upstream },
        eYC: { fromNodeUid: "Y", fromEntry: 1, edgeKind: "required", content: upstream },
      },
    }),
  );

  const st = StalenessEngine.evaluate(plan, store, "g1", "main");
  assert.equal(st.J.status, "fresh", "judge 按 deliveredByEdge 命中，不看评审话术");
  assert.equal(st.Y.status, "bypassed");
  assert.equal(st.C.status, "fresh", "下游按真实投递内容命中，不假标脏");
  rmSync(dir, { recursive: true, force: true });
});

test("P0-02：Pin 下发内容与下游输入同哈希域，稳定 fresh", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = makePlan(
    [{ uid: "A" }, { uid: "B" }, { uid: "C" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
    ],
  );
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "a1" } }));
  await store.recordEntry("g1", "main", makeRecord(plan, "B", { output: { content: "b0" } }));
  await store.pinSlot("g1", "main", "B", { payload: { content: "pin-b" } });
  await store.recordEntry("g1", "main", makeRecord(plan, "C", {
    inputsByEdge: { eBC: { fromNodeUid: "B", fromEntry: 1, edgeKind: "required", content: "pin-b" } },
  }));
  const st = StalenessEngine.evaluate(plan, store, "g1", "main");
  assert.equal(st.B.status, "pinned");
  assert.equal(st.C.status, "fresh", "Pin 下发串与下游输入同一哈希函数");
  rmSync(dir, { recursive: true, force: true });
});

test("P1-07：clearNodes / replay_from_node 遇 Pin 停止穿透，forceThroughPinned 才穿透", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = makePlan(
    [{ uid: "A" }, { uid: "B" }, { uid: "C" }],
    [
      { id: "eAB", from: "A", to: "B" },
      { id: "eBC", from: "B", to: "C" },
    ],
  );
  for (const uid of ["A", "B", "C"]) {
    await store.recordEntry("g1", "main", makeRecord(plan, uid));
  }
  await store.pinSlot("g1", "main", "B", { payload: { content: "pin-b" } });

  const r1 = await store.clearNodes("g1", "main", ["A"], plan, {
    includeDownstream: true,
    clearSessions: false,
  });
  assert.deepEqual(r1.clearedNodeUids, ["A"], "B 被 Pin 保护，C 不受波及");
  assert.deepEqual(r1.skippedPinnedUids, ["B"]);
  assert.deepEqual(r1.pinBlockedBoundaryUids, ["B"]);
  assert.equal(store.getSlotMeta("g1", "main", "C").entryCount, 1);

  const r2 = await store.clearNodes("g1", "main", ["A"], plan, {
    includeDownstream: true,
    clearSessions: false,
    forceThroughPinned: true,
  });
  assert.deepEqual(r2.clearedNodeUids, ["A", "B", "C"]);
  assert.deepEqual(r2.skippedPinnedUids, []);

  const staleness: Record<string, StaleState> = {
    A: state("A", "stale"),
    B: state("B", "pinned"),
    C: state("C", "fresh"),
  };
  const p1 = StalenessEngine.planPartialExecution(
    plan,
    staleness,
    { mode: "replay_from_node", nodeUid: "A" },
    store,
    "g1",
    "main",
  );
  assert.deepEqual(p1.nodesToExecute, ["A"], "默认遇 Pin 停止穿透");
  const p2 = StalenessEngine.planPartialExecution(
    plan,
    staleness,
    { mode: "replay_from_node", nodeUid: "A", forceThroughPinned: true } as never,
    store,
    "g1",
    "main",
  );
  assert.deepEqual(p2.nodesToExecute, ["A", "C"]);
  assert.ok(p2.nodesReusedFromSlot.includes("B"));
  rmSync(dir, { recursive: true, force: true });
});

test("P1-09：崩溃窗口重编号自愈 + reconcileSlotMeta 修复 meta 落后", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  const slot = slotPath(dir, "g1", "main", "A");
  const entryFile = join(slot, "entries", "0001.json");
  const metaFile = join(slot, "meta.json");
  mkdirSync(dirname(entryFile), { recursive: true });
  const crashed = makeRecord(plan, "A", { output: { content: "崩溃前" } });
  writeFileSync(entryFile, JSON.stringify({ ...crashed, entry: 1 }, null, 2), "utf8");
  writeFileSync(metaFile, JSON.stringify({ nodeUid: "A", nextEntry: 1 }, null, 2), "utf8");

  // recordEntry 扫描 entries/ 后分配 2，绝不覆盖 0001.json。
  const r2 = await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "新" } }));
  assert.equal(r2.entry, 2);
  assert.equal(store.getEntry("g1", "main", "A", 1)!.output.content, "崩溃前");
  assert.equal(store.getSlotMeta("g1", "main", "A").entryCount, 2);

  // 模拟 meta 再次落后：reconcile 后 nextEntry/latestEntry 追上 entries/。
  writeFileSync(metaFile, JSON.stringify({ nodeUid: "A", nextEntry: 1 }, null, 2), "utf8");
  const info = store.reconcileSlotMeta("g1", "main", "A");
  assert.equal(info.latestEntry, 2);
  assert.equal(info.entryCount, 2);
  const r3 = await store.recordEntry("g1", "main", makeRecord(plan, "A", { output: { content: "再新" } }));
  assert.equal(r3.entry, 3);
  rmSync(dir, { recursive: true, force: true });
});

test("P1-10：writeBlackboard 并发串行 + 同值不 bump 版本", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const v1 = await store.writeBlackboard("g1", "main", "k", "v1", "tester");
  assert.equal(v1.version, 1);
  const same = await store.writeBlackboard("g1", "main", "k", "v1", "tester");
  assert.equal(same.version, 1, "同值幂等，不 bump");
  const v2 = await store.writeBlackboard("g1", "main", "k", "v2", "tester");
  assert.equal(v2.version, 2);

  await Promise.all([
    store.writeBlackboard("g1", "main", "a", 1, "t"),
    store.writeBlackboard("g1", "main", "b", 2, "t"),
    store.writeBlackboard("g1", "main", "c", 3, "t"),
  ]);
  const bb = store.readBlackboard("g1", "main");
  assert.deepEqual([bb.a?.value, bb.b?.value, bb.c?.value], [1, 2, 3], "并行写不同 key 不丢更新");

  await Promise.all(
    Array.from({ length: 10 }, (_, i) => store.writeBlackboard("g1", "main", "race", i, "t")),
  );
  assert.equal(store.readBlackboard("g1", "main").race?.version, 10, "并发同 key 串行递增");
  rmSync(dir, { recursive: true, force: true });
});

test("P1-31：bypassed 继承上游标脏 + 缺失黑板 key 优雅标脏", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const planV1 = makePlan(
    [{ uid: "A", config: { persona: "p1" } }, { uid: "Y", execMode: "bypass" }, { uid: "C" }],
    [
      { id: "eAY", from: "A", to: "Y" },
      { id: "eYC", from: "Y", to: "C" },
    ],
  );
  await store.recordEntry("g1", "main", makeRecord(planV1, "A", { output: { content: "a1" } }));
  await store.recordEntry("g1", "main", makeRecord(planV1, "Y", {
    inputsByEdge: { eAY: { fromNodeUid: "A", fromEntry: 1, edgeKind: "required", content: "a1" } },
    output: { content: "a1" },
  }));
  await store.recordEntry("g1", "main", makeRecord(planV1, "C", {
    inputsByEdge: { eYC: { fromNodeUid: "Y", fromEntry: 1, edgeKind: "required", content: "a1" } },
  }));

  const planV2 = makePlan(
    [{ uid: "A", config: { persona: "p2" } }, { uid: "Y", execMode: "bypass" }, { uid: "C" }],
    [
      { id: "eAY", from: "A", to: "Y" },
      { id: "eYC", from: "Y", to: "C" },
    ],
  );
  const st = StalenessEngine.evaluate(planV2, store, "g1", "main");
  assert.equal(st.A.status, "stale");
  assert.equal(st.Y.status, "bypassed");
  assert.ok(st.Y.reasons.some((r) => r.code === "upstream_stale"), "bypass 继承上游标脏");
  assert.equal(st.C.status, "stale");
  assert.ok(st.C.reasons.some((r) => r.code === "upstream_stale"), "下游继续透传");

  // 缺失黑板 key：视为 version=0，标脏但不崩。
  const planBb = makePlan([{ uid: "A", config: { blackboardReads: ["gone"] } }], []);
  await store.recordEntry("g2", "main", makeRecord(planBb, "A", {
    blackboardReadVersions: { gone: 1 },
  }));
  const st2 = StalenessEngine.evaluate(planBb, store, "g2", "main");
  assert.equal(st2.A.status, "stale");
  assert.ok(st2.A.reasons.some((r) => r.code === "blackboard_changed" && r.sourceId === "gone"));
  rmSync(dir, { recursive: true, force: true });
});

test("P1-33：forkBranch 记录 anchorSnapRef 与 blackboardSnapshot", async () => {
  const dir = tmp();
  const store = new SlotArchiveStore({ workspaceDir: dir });
  const plan = linearPlan();
  await store.writeBlackboard("g1", "main", "spec", "v1", "tester");
  await store.recordEntry("g1", "main", makeRecord(plan, "A", {
    workspaceSnapBefore: "snapA-before",
    workspaceSnapAfter: "snapA-after",
    blackboardReadVersions: { spec: 1 },
  }));

  const forked = store.forkBranch("g1", { fromBranchId: "main", atNodeUid: "A", name: "time-travel", plan });
  const stored = store.listBranches("g1").branches.find((b) => b.id === forked.id)!;
  assert.equal(stored.anchorSnapRef, "snapA-after");
  assert.deepEqual(stored.blackboardSnapshot, { spec: { value: "v1", version: 1 } });

  // 分叉后黑板版本前进：保留分叉点版本号（值不可回溯时记 undefined）。
  await store.writeBlackboard("g1", "main", "spec", "v2", "tester");
  const forked2 = store.forkBranch("g1", { fromBranchId: "main", atNodeUid: "A", name: "time-travel-2", plan });
  const stored2 = store.listBranches("g1").branches.find((b) => b.id === forked2.id)!;
  assert.equal(stored2.blackboardSnapshot?.spec.version, 1);
  assert.equal(stored2.blackboardSnapshot?.spec.value, undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("P1-45：promoteBranch 明确选取最新快照时间戳并返回 appliedSnapRef", async () => {
  const dir = tmp();
  const vcs = new MockVcs();
  const store = new SlotArchiveStore({ workspaceDir: dir, vcs });
  const plan = linearPlan();
  await store.recordEntry("g1", "main", makeRecord(plan, "A", { timestamp: 10, workspaceSnapAfter: "old" }));
  await store.recordEntry("g1", "main", makeRecord(plan, "B", { timestamp: 20, workspaceSnapAfter: "new" }));
  const forked = store.forkBranch("g1", { fromBranchId: "main", atNodeUid: "B", name: "promote-me", plan });

  const res = await store.promoteBranch("g1", forked.id, { applyWorkspaceSnap: true });
  assert.equal(res.appliedSnapRef, "new", "取最新时间戳且含 workspaceSnapAfter 的记录");
  assert.ok(vcs.restored.some((r) => r.snapRef === "new"));

  // 无快照分支：明确返回 undefined，不静默吞错。
  const dir2 = tmp();
  const store2 = new SlotArchiveStore({ workspaceDir: dir2, vcs: new MockVcs() });
  await store2.recordEntry("g3", "main", makeRecord(plan, "A"));
  const forked2 = store2.forkBranch("g3", { fromBranchId: "main", atNodeUid: "A", name: "no-snap", plan });
  const res2 = await store2.promoteBranch("g3", forked2.id, { applyWorkspaceSnap: true });
  assert.equal(res2.appliedSnapRef, undefined);
  rmSync(dir, { recursive: true, force: true });
  rmSync(dir2, { recursive: true, force: true });
});
