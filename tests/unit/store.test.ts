/** 存储单元测试：事件日志 / 运行存储 / 图版本。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, GraphStore, RunStore } from "@calcite/store";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-store-"));
}

test("事件日志：追加、读取、seq 单调", () => {
  const dir = tmp();
  const log = new EventLog(join(dir, "e.jsonl"));
  const a = log.append({ type: "a", timestamp: 1 });
  const b = log.append({ type: "b", nodeId: "n", timestamp: 2 });
  assert.equal(a.seq, 1);
  assert.equal(b.seq, 2);
  assert.equal(log.readAll().length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test("事件日志：重开时从文件回填 seq（不撞号）", () => {
  const dir = tmp();
  const file = join(dir, "e.jsonl");
  new EventLog(file).append({ type: "a", timestamp: 1 });
  const reopened = new EventLog(file);
  const c = reopened.append({ type: "c", timestamp: 3 });
  assert.equal(c.seq, 2, "seq 应接着文件里的最大序号");
  rmSync(dir, { recursive: true, force: true });
});

test("事件日志：半截/损坏行直接报错，不静默截断", () => {
  const dir = tmp();
  const file = join(dir, "e.jsonl");
  writeFileSync(file, "{\"seq\":1,\"type\":\"a\"}\n{not json}\n", "utf8");
  assert.throws(() => new EventLog(file));
  rmSync(dir, { recursive: true, force: true });
});

test("RunStore：检查点与节点消息", () => {
  const dir = tmp();
  const store = new RunStore(join(dir, "run-1"));
  assert.equal(store.latestCheckpoint(), undefined);

  store.emit({ seq: 1, type: "run_started", timestamp: 1 });
  store.checkpoint(
    {
      status: "running",
      nodeState: { w: { state: "complete", entry: 1, rejectCount: 0, pending: {}, forceReady: false } },
      loops: { w: 0 },
      outputs: {},
    },
    1,
  );
  const cp = store.latestCheckpoint();
  assert.equal(cp?.seq, 1);
  assert.equal(cp?.state.nodeState["w"]?.state, "complete");

  store.appendMessage({ nodeId: "w", entry: 1, input: "a", output: "b", timestamp: 2 });
  assert.equal(store.listMessages().length, 1);
  assert.equal(store.list().length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("GraphStore：版本递增 + 运行快照", () => {
  const dir = tmp();
  const gs = new GraphStore(join(dir, "graphs"));
  const graph: any = { id: "g1", nodes: {}, edges: {} };

  const v1 = gs.save(graph, "first");
  const v2 = gs.save({ ...graph, name: "changed" }, "second");
  assert.equal(v1, 1);
  assert.equal(v2, 2);
  assert.equal(gs.load("g1").name, "changed");
  assert.equal(gs.load("g1", 1).name, undefined);
  assert.deepEqual(gs.listVersions("g1").map((v) => v.version), [1, 2]);

  gs.snapshotRun("g1", "run-x", graph);
  assert.equal(gs.loadRunSnapshot("g1", "run-x")?.id, "g1");
  assert.equal(gs.loadRunSnapshot("g1", "nope"), undefined);
  rmSync(dir, { recursive: true, force: true });
});

test("损坏的检查点/索引 → 抛错，不静默", () => {
  const dir = tmp();
  const store = new RunStore(join(dir, "run"));
  writeFileSync(join(dir, "run", "state.json"), "{not json", "utf8");
  assert.throws(() => store.latestCheckpoint());

  const gs = new GraphStore(join(dir, "graphs"));
  gs.save({ id: "g", nodes: {}, edges: {} });
  const indexFile = join(dir, "graphs", "versions", "g", "index.json");
  writeFileSync(indexFile, "{not json", "utf8");
  assert.throws(() => gs.listVersions("g"));
  rmSync(dir, { recursive: true, force: true });
});

test("GraphStore：不安全 id（路径穿越）被拒", () => {
  const dir = tmp();
  const gs = new GraphStore(join(dir, "graphs"));
  assert.throws(() => gs.save({ id: "../evil", nodes: {}, edges: {} }));
  assert.throws(() => gs.load("a/b"));
  assert.throws(() => gs.snapshotRun("g", "..", { id: "g", nodes: {}, edges: {} }));
  rmSync(dir, { recursive: true, force: true });
});

test("GraphStore：当前图文件存在且可回读", () => {
  const dir = tmp();
  const gs = new GraphStore(join(dir, "graphs"));
  gs.save({ id: "g", nodes: {}, edges: {} });
  assert.ok(existsSync(join(dir, "graphs", "g.json")));
  rmSync(dir, { recursive: true, force: true });
});
