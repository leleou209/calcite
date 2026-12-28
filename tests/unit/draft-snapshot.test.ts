/**
 * Stage 1 Backend：草稿就地覆盖（commitMode: "draft"）+ 手动版本快照归档（graph.snapshot）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraphEditor, GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { createCalciteDaemon, type CalciteDaemon } from "@calcite/daemon";
import type { ExecutorFactoryV2, GraphOp, RuntimeEvent } from "@calcite/contract";

function editorEnv(): {
  ws: string;
  store: GraphPackageStore;
  editor: GraphEditor;
  cleanup: () => void;
} {
  const ws = mkdtempSync(join(tmpdir(), "calcite-draft-snap-"));
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const store = new GraphPackageStore(ws);
  let tick = 1_700_000_000_000;
  const editor = new GraphEditor({ store, prefabs, now: () => ++tick });
  return { ws, store, editor, cleanup: () => rmSync(ws, { recursive: true, force: true }) };
}

const BASE_OPS: GraphOp[] = [
  { op: "instantiate_prefab", uid: "src", prefabId: "builtin:source-task" },
  { op: "instantiate_prefab", uid: "snk", prefabId: "builtin:sink-artifact" },
  { op: "add_edge", edge: { id: "e1", from: "src", to: "snk", kind: "required", enabled: true } },
];

function listVersionFiles(ws: string, graphId: string): string[] {
  return readdirSync(join(ws, ".calcite", "graphs", graphId, "versions"))
    .filter((f) => /^\d+\.json$/.test(f))
    .sort();
}

test("commitMode=draft：结构性变更就地覆盖 graph.json，不 bump version / 不写版本快照，hasDraftChanges=true，保留乐观锁", async () => {
  const e = editorEnv();
  try {
    assert.equal(e.store.hasDraftChanges("g"), false, "图不存在时 hasDraftChanges 为 false");

    const v1 = await e.editor.apply("g", {
      baseVersion: 0,
      idempotencyKey: "k-init",
      ops: BASE_OPS,
    });
    assert.equal(v1.ok, true);
    if (!v1.ok) return;
    assert.equal(v1.version, 1);
    assert.equal(e.store.hasDraftChanges("g"), false, "刚归档 v1 后无草稿改动");

    // 结构性操作（新增节点 + 新增边）走 commitMode: "draft"
    const draft1 = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-draft-struct-1",
      commitMode: "draft",
      message: "草稿新增工程师节点",
      ops: [
        { op: "instantiate_prefab", uid: "eng", prefabId: "builtin:engineer" },
        { op: "delete_edge", id: "e1" },
        { op: "add_edge", edge: { id: "e1a", from: "src", to: "eng", kind: "required", enabled: true } },
        { op: "add_edge", edge: { id: "e1b", from: "eng", to: "snk", kind: "required", enabled: true } },
      ],
    });
    assert.equal(draft1.ok, true);
    if (!draft1.ok) return;
    assert.equal(draft1.version, 1, "draft 模式不得 bump version");
    assert.equal(draft1.minor, true);
    assert.equal(draft1.draft, true);
    assert.equal(draft1.minorSeq, 1);
    assert.equal(typeof draft1.hash, "string");
    assert.equal(draft1.hasDraftChanges, true);

    assert.equal(e.store.hasDraftChanges("g"), true, "graph.json 与 versions/1.json 哈希不同");
    assert.deepEqual(listVersionFiles(e.ws, "g"), ["1.json"], "draft 不得生成 versions/2.json");

    const current = e.store.loadTopology("g")!;
    assert.equal(current.version, 1);
    assert.ok(current.nodes.eng, "graph.json 已包含新增节点 eng");
    assert.ok(current.edges.e1a && current.edges.e1b, "graph.json 已包含新增边");

    const v1Snap = e.store.loadVersion("g", 1)!;
    assert.equal(v1Snap.nodes.eng, undefined, "versions/1.json 必须保持不可变");

    // 幂等重放保持 minor: true & draft: true
    const replay = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-draft-struct-1",
      commitMode: "draft",
      ops: [{ op: "patch_node_overrides", uid: "src", patch: { label: "不应生效" } }],
    });
    assert.equal(replay.ok, true);
    if (!replay.ok) return;
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.minor, true);
    assert.equal(replay.draft, true);
    assert.equal(replay.minorSeq, 1);
    assert.equal(replay.graph.nodes.src?.overrides.label, undefined);

    // 乐观锁校验：expectedMinorSeq 不匹配 → 409
    const seqConflict = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-draft-seq-conflict",
      commitMode: "draft",
      expectedMinorSeq: 0,
      ops: [{ op: "patch_node_overrides", uid: "eng", patch: { label: "冲突" } }],
    });
    assert.equal(seqConflict.ok, false);
    if (!seqConflict.ok) assert.equal(seqConflict.code, 409);

    // 乐观锁校验：expectedHash 不匹配 → 409
    const hashConflict = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-draft-hash-conflict",
      commitMode: "draft",
      expectedMinorSeq: 1,
      expectedHash: "0000000000000000",
      ops: [{ op: "patch_node_overrides", uid: "eng", patch: { label: "冲突" } }],
    });
    assert.equal(hashConflict.ok, false);
    if (!hashConflict.ok) assert.equal(hashConflict.code, 409);

    // 携带正确 expectedMinorSeq + expectedHash 成功继续草稿覆盖
    const draft2 = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-draft-2",
      commitMode: "draft",
      expectedMinorSeq: 1,
      expectedHash: draft1.hash,
      ops: [{ op: "patch_node_overrides", uid: "eng", patch: { label: "二号工程师" } }],
    });
    assert.equal(draft2.ok, true);
    if (!draft2.ok) return;
    assert.equal(draft2.version, 1);
    assert.equal(draft2.minorSeq, 2);
    assert.notEqual(draft2.hash, draft1.hash);
    assert.equal(e.store.hasDraftChanges("g"), true);
  } finally {
    e.cleanup();
  }
});

test("GraphEditor.snapshot：归档草稿生成不可变版本并清零 hasDraftChanges；无改动无 message 时幂等 created=false；有 message 可打命名快照", async () => {
  const e = editorEnv();
  try {
    await e.editor.apply("g", { baseVersion: 0, idempotencyKey: "k-init", ops: BASE_OPS });

    // 先做一次草稿改动
    await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-draft",
      commitMode: "draft",
      ops: [{ op: "patch_node_overrides", uid: "src", patch: { label: "草稿标题" } }],
    });
    assert.equal(e.store.hasDraftChanges("g"), true);

    // 手动快照归档
    const snap1 = await e.editor.snapshot({ graphId: "g", message: "保存草稿里程碑" });
    assert.equal(snap1.ok, true);
    assert.equal(snap1.created, true);
    assert.equal(snap1.version, 2);
    assert.equal(snap1.hasDraftChanges, false);
    assert.equal(snap1.revision.version, 2);
    assert.equal(e.store.hasDraftChanges("g"), false);
    assert.deepEqual(listVersionFiles(e.ws, "g"), ["1.json", "2.json"]);

    const v2 = e.store.loadVersion("g", 2)!;
    assert.equal(v2.version, 2);
    assert.equal(v2.nodes.src?.overrides.label, "草稿标题");
    const versions = e.store.listVersions("g");
    assert.equal(versions.length, 2);
    assert.equal(versions[1]?.message, "保存草稿里程碑");

    // 无改动且无 message 再次调用：幂等不制造空版本
    const snapNoop = await e.editor.snapshot({ graphId: "g" });
    assert.equal(snapNoop.ok, true);
    assert.equal(snapNoop.created, false);
    assert.equal(snapNoop.version, 2);
    assert.equal(snapNoop.hasDraftChanges, false);
    assert.deepEqual(listVersionFiles(e.ws, "g"), ["1.json", "2.json"]);

    // 空白 message 也视为无 message，幂等返回 created=false
    const snapWhitespace = await e.editor.snapshot({ graphId: "g", message: "   " });
    assert.equal(snapWhitespace.created, false);
    assert.equal(snapWhitespace.version, 2);

    // 无改动但传入显式 message：允许打命名快照
    const snapNamed = await e.editor.snapshot({
      graphId: "g",
      message: "Release Checkpoint",
      idempotencyKey: "snap-rel-1",
    });
    assert.equal(snapNamed.ok, true);
    assert.equal(snapNamed.created, true);
    assert.equal(snapNamed.version, 3);
    assert.equal(snapNamed.hasDraftChanges, false);
    assert.deepEqual(listVersionFiles(e.ws, "g"), ["1.json", "2.json", "3.json"]);

    // 同 idempotencyKey 重放：去重且不新建版本
    const snapReplay = await e.editor.snapshot({
      graphId: "g",
      message: "Release Checkpoint",
      idempotencyKey: "snap-rel-1",
    });
    assert.equal(snapReplay.ok, true);
    assert.equal(snapReplay.created, false);
    assert.equal(snapReplay.version, 3);
    assert.equal(snapReplay.deduplicated, true);
    assert.deepEqual(listVersionFiles(e.ws, "g"), ["1.json", "2.json", "3.json"]);
  } finally {
    e.cleanup();
  }
});

test("commitMode=snapshot 强制写不可变版本；省略 commitMode 保持既有默认行为 100% 兼容", async () => {
  const e = editorEnv();
  try {
    await e.editor.apply("g", { baseVersion: 0, idempotencyKey: "k1", ops: BASE_OPS });

    // commitMode: "snapshot" 即使与 mode: "minor" 同时出现，也必须强制写版本快照
    const forcedSnap = await e.editor.apply("g", {
      baseVersion: 1,
      idempotencyKey: "k-force-snap",
      mode: "minor",
      commitMode: "snapshot",
      ops: [{ op: "patch_node_overrides", uid: "src", patch: { label: "强制快照" } }],
    });
    assert.equal(forcedSnap.ok, true);
    if (!forcedSnap.ok) return;
    assert.equal(forcedSnap.version, 2);
    assert.equal(forcedSnap.minor, undefined);
    assert.equal(e.store.hasDraftChanges("g"), false);
    assert.deepEqual(listVersionFiles(e.ws, "g"), ["1.json", "2.json"]);

    // 省略 commitMode + 省略 mode：默认推进版本（既有行为）
    const defaultApply = await e.editor.apply("g", {
      baseVersion: 2,
      idempotencyKey: "k-default",
      ops: [{ op: "patch_node_overrides", uid: "snk", patch: { label: "默认行为" } }],
    });
    assert.equal(defaultApply.ok, true);
    if (!defaultApply.ok) return;
    assert.equal(defaultApply.version, 3);
    assert.equal(defaultApply.minor, undefined);

    // 省略 commitMode + mode: "minor"：既有 minor 行为（不含 draft: true）
    const legacyMinor = await e.editor.apply("g", {
      baseVersion: 3,
      idempotencyKey: "k-legacy-minor",
      mode: "minor",
      ops: [{ op: "patch_node_overrides", uid: "snk", patch: { label: "旧 minor" } }],
    });
    assert.equal(legacyMinor.ok, true);
    if (!legacyMinor.ok) return;
    assert.equal(legacyMinor.version, 3);
    assert.equal(legacyMinor.minor, true);
    assert.equal(legacyMinor.draft, undefined);
    assert.equal(e.store.hasDraftChanges("g"), true);
  } finally {
    e.cleanup();
  }
});

test("Daemon RPC + SSE 端到端：graph.apply(commitMode=draft) → graph.load(hasDraftChanges) → graph.snapshot", async () => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-draft-daemon-"));
  const TOKEN = "draft-snap-token";
  const dummyExecutor: ExecutorFactoryV2 = {
    create: async (node) => ({
      nodeUid: node.uid,
      execute: async () => ({ content: "ok" }),
      reset: async () => undefined,
      refresh: async () => undefined,
      dispose: async () => undefined,
    }),
  };
  const daemon: CalciteDaemon = await createCalciteDaemon({
    workspaceDir: ws,
    port: 0,
    token: TOKEN,
    executorFactory: dummyExecutor,
    version: "stage1-test",
  });
  const base = `http://127.0.0.1:${daemon.address.port}`;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const res = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        Connection: "close",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const sseEvents: RuntimeEvent[] = [];
  const unsubscribe = daemon.eventHub.subscribeGraph("g1", (ev) => sseEvents.push(ev));

  try {
    const created = await rpc("workspace.create_graph", { graphId: "g1", name: "Draft Test" });
    assert.equal(created.status, 200);

    // 初始 graph.load 应携带 revision 与 hasDraftChanges=false
    const loaded0 = await rpc("graph.load", { graphId: "g1" });
    assert.equal(loaded0.status, 200);
    assert.equal(loaded0.body.result.version, 1);
    assert.equal(loaded0.body.result.hasDraftChanges, false);
    assert.equal(loaded0.body.result.revision.version, 1);
    assert.equal(loaded0.body.result.revision.minorSeq, 0);
    assert.equal(typeof loaded0.body.result.revision.hash, "string");

    // 草稿态添加节点和边
    const draftRes = await rpc("graph.apply", {
      graphId: "g1",
      baseVersion: 1,
      idempotencyKey: "rpc-draft-1",
      commitMode: "draft",
      ops: BASE_OPS,
    });
    assert.equal(draftRes.status, 200, JSON.stringify(draftRes.body));
    assert.equal(draftRes.body.result.version, 1);
    assert.equal(draftRes.body.result.minor, true);
    assert.equal(draftRes.body.result.draft, true);
    assert.equal(draftRes.body.result.hasDraftChanges, true);

    // 验证 SSE 广播携带 minor: true, draft: true
    assert.equal(sseEvents.length, 1);
    assert.equal(sseEvents[0]?.type, "graph_version_bumped");
    assert.equal(sseEvents[0]?.data?.version, 1);
    assert.equal(sseEvents[0]?.data?.minor, true);
    assert.equal(sseEvents[0]?.data?.draft, true);

    // graph.load 反映 hasDraftChanges: true 且版本号仍为 1
    const loaded1 = await rpc("graph.load", { graphId: "g1" });
    assert.equal(loaded1.body.result.version, 1);
    assert.equal(loaded1.body.result.hasDraftChanges, true);
    assert.equal(loaded1.body.result.revision.minorSeq, 1);
    assert.ok(loaded1.body.result.nodes.src);

    // versions 仍只有 [1]
    const versionsBefore = await rpc("graph.versions", { graphId: "g1" });
    assert.deepEqual(versionsBefore.body.result.map((v: any) => v.version), [1]);

    // 手动快照归档 RPC：graph.snapshot
    const snapRes = await rpc("graph.snapshot", {
      graphId: "g1",
      message: "手动归档 v2",
      idempotencyKey: "rpc-snap-1",
    });
    assert.equal(snapRes.status, 200, JSON.stringify(snapRes.body));
    assert.equal(snapRes.body.result.ok, true);
    assert.equal(snapRes.body.result.version, 2);
    assert.equal(snapRes.body.result.created, true);
    assert.equal(snapRes.body.result.hasDraftChanges, false);
    assert.equal(snapRes.body.result.revision.version, 2);

    // 验证 SSE 广播携带 minor: false, snapshot: true
    assert.equal(sseEvents.length, 2);
    assert.equal(sseEvents[1]?.type, "graph_version_bumped");
    assert.equal(sseEvents[1]?.data?.version, 2);
    assert.equal(sseEvents[1]?.data?.minor, false);
    assert.equal(sseEvents[1]?.data?.snapshot, true);

    // graph.load 反映 hasDraftChanges: false 且版本为 2
    const loaded2 = await rpc("graph.load", { graphId: "g1" });
    assert.equal(loaded2.body.result.version, 2);
    assert.equal(loaded2.body.result.hasDraftChanges, false);

    // versions 已包含 [1, 2]，catalog 也同步至 v2
    const versionsAfter = await rpc("graph.versions", { graphId: "g1" });
    assert.deepEqual(versionsAfter.body.result.map((v: any) => v.version), [1, 2]);
    assert.equal(versionsAfter.body.result[1].message, "手动归档 v2");
    const listed = await rpc("workspace.list_graphs", {});
    assert.equal(listed.body.result.find((g: any) => g.graphId === "g1").version, 2);

    // 无改动再次调用 graph.snapshot：幂等 created=false，不发 SSE
    const snapNoop = await rpc("graph.snapshot", { graphId: "g1" });
    assert.equal(snapNoop.status, 200);
    assert.equal(snapNoop.body.result.created, false);
    assert.equal(snapNoop.body.result.version, 2);
    assert.equal(sseEvents.length, 2, "created=false 时不得重复广播 SSE");

    // 非法 commitMode 校验拒绝
    const badMode = await rpc("graph.apply", {
      graphId: "g1",
      baseVersion: 2,
      idempotencyKey: "bad-mode",
      commitMode: "invalid",
      ops: [],
    });
    assert.equal(badMode.status, 400);

    // 检查磁盘 versions/index.json 与 versions/2.json 一致
    const v2Disk = JSON.parse(
      readFileSync(join(ws, ".calcite", "graphs", "g1", "versions", "2.json"), "utf8"),
    ) as { version: number; nodes: Record<string, unknown> };
    assert.equal(v2Disk.version, 2);
    assert.ok(v2Disk.nodes.src && v2Disk.nodes.snk);
  } finally {
    unsubscribe();
    await daemon.close("test");
    rmSync(ws, { recursive: true, force: true });
  }
});
