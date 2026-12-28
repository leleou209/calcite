/** @calcite/store v2 单元测试：WorkspaceCatalog / EventLog.readAfter / RunMetaStore。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveCorruptError, type CostMetrics, type RuntimeEvent } from "@calcite/contract";
import { EventLog, RunMetaStore, WorkspaceCatalog, computeCostTotals } from "@calcite/store";

let tmpCounter = 0;

function tmp(): string {
  // pid + 单调计数器：即使同进程高并发并跑也绝不撞名（消除偶发抖动）。
  return mkdtempSync(join(tmpdir(), `calcite-store-v2-${process.pid}-${tmpCounter++}-`));
}

function cost(over: Partial<CostMetrics> = {}): CostMetrics {
  return {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 2,
    estimatedUsd: 0.5,
    durationMs: 100,
    model: "m",
    ...over,
  };
}

// ── WorkspaceCatalog ──────────────────────────────────────────────────────────
test("WorkspaceCatalog：初始化生成 workspace.json 与 .calcite/.gitignore 默认忽略", () => {
  const ws = tmp();
  const cat = new WorkspaceCatalog(ws);
  cat.init();
  assert.ok(existsSync(join(ws, ".calcite", "workspace.json")));
  const gi = join(ws, ".calcite", ".gitignore");
  assert.ok(existsSync(gi));
  const text = readFileSync(gi, "utf8");
  for (const entry of ["archive/", "runs/", "worktrees/", "sessions/", "cache/"]) {
    assert.ok(text.includes(entry), `默认忽略应含 ${entry}`);
  }
  rmSync(ws, { recursive: true, force: true });
});

test("WorkspaceCatalog：注册 / 按 profileTag 筛选 / 默认图包", () => {
  const ws = tmp();
  const cat = new WorkspaceCatalog(ws);
  cat.init();
  cat.registerGraph({ graphId: "g1", name: "一", profileTags: ["research"], version: 1 });
  cat.registerGraph({ graphId: "g2", name: "二", profileTags: ["coding"], version: 1 });
  cat.registerGraph({ graphId: "g3", name: "三", profileTags: ["research", "coding"], version: 1 });

  assert.deepEqual(cat.listGraphs().map((g) => g.graphId), ["g1", "g2", "g3"]);
  assert.deepEqual(cat.listGraphs({ profileTag: "research" }).map((g) => g.graphId), ["g1", "g3"]);
  assert.deepEqual(cat.listGraphs({ profileTag: "coding" }).map((g) => g.graphId), ["g2", "g3"]);

  assert.equal(cat.getDefaultGraph(), undefined);
  cat.setDefaultGraph("g2");
  assert.equal(cat.getDefaultGraph()?.graphId, "g2");
  assert.throws(() => cat.setDefaultGraph("nope"));

  cat.removeGraph("g2");
  assert.equal(cat.getDefaultGraph(), undefined, "移除默认图包后默认引用清空");
  rmSync(ws, { recursive: true, force: true });
});

test("WorkspaceCatalog：只克隆轻拓扑（graph.json + layout.json），不拷重留档", () => {
  const ws = tmp();
  const cat = new WorkspaceCatalog(ws);
  cat.init();
  const srcDir = join(ws, ".calcite", "graphs", "g1");
  mkdirSync(join(srcDir, "runs"), { recursive: true });
  writeFileSync(join(srcDir, "graph.json"), JSON.stringify({ id: "g1", name: "源", version: 1 }), "utf8");
  writeFileSync(join(srcDir, "layout.json"), JSON.stringify({ nodes: {} }), "utf8");
  writeFileSync(join(srcDir, "runs", "heavy.json"), "heavy", "utf8");
  cat.registerGraph({ graphId: "g1", name: "源", profileTags: ["research"], version: 1 });

  const cloned = cat.cloneGraphFiles("g1", "g2", "克隆");
  assert.equal(cloned.graphId, "g2");
  assert.equal(cat.getGraph("g2")?.name, "克隆");

  const dstDir = join(ws, ".calcite", "graphs", "g2");
  const clonedGraph = JSON.parse(readFileSync(join(dstDir, "graph.json"), "utf8")) as {
    id: string;
    name: string;
  };
  assert.equal(clonedGraph.id, "g2", "克隆体必须是独立身份");
  assert.equal(clonedGraph.name, "克隆");
  assert.ok(existsSync(join(dstDir, "layout.json")));
  assert.equal(existsSync(join(dstDir, "runs")), false, "重留档不得被克隆");
  rmSync(ws, { recursive: true, force: true });
});

test("WorkspaceCatalog：损坏 workspace.json → ArchiveCorruptError", () => {
  const ws = tmp();
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "workspace.json"), "{not json", "utf8");
  assert.throws(() => new WorkspaceCatalog(ws), ArchiveCorruptError);
  rmSync(ws, { recursive: true, force: true });
});

// ── EventLog.readAfter ────────────────────────────────────────────────────────
test("EventLog.readAfter：增量游标 + limit + 单调递增", () => {
  const dir = tmp();
  const log = new EventLog(join(dir, "e.jsonl"));
  const events: Array<Omit<RuntimeEvent, "seq">> = [
    { type: "a", timestamp: 1 },
    { type: "b", timestamp: 2 },
    { type: "c", timestamp: 3 },
    { type: "d", timestamp: 4 },
  ];
  for (const e of events) log.append(e);

  assert.deepEqual(log.readAfter(0).map((e) => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(log.readAfter(2).map((e) => e.seq), [3, 4]);
  assert.deepEqual(log.readAfter(2, { limit: 1 }).map((e) => e.seq), [3]);
  assert.deepEqual(log.readAfter(99).length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("EventLog.readAfter：toleratePartialTail 容忍未刷完的最后一行", () => {
  const dir = tmp();
  const file = join(dir, "e.jsonl");
  const log = new EventLog(file);
  log.append({ type: "a", timestamp: 1 });
  log.append({ type: "b", timestamp: 2 });
  // 模拟并发追加写到一半（无换行、JSON 不完整）。
  appendFileSync(file, "{\"seq\":3,\"type\":", "utf8");

  assert.deepEqual(log.readAfter(0, { toleratePartialTail: true }).map((e) => e.seq), [1, 2]);
  assert.throws(() => log.readAfter(0), /无法解析/);
  // readAll 仍严格（旧行为不破坏）。
  assert.throws(() => log.readAll());
  rmSync(dir, { recursive: true, force: true });
});

test("EventLog.readAfter：中间损坏行严格抛错（不因容忍尾行而放过）", () => {
  const dir = tmp();
  const file = join(dir, "e.jsonl");
  const log = new EventLog(file);
  const good1 = JSON.stringify({ seq: 1, type: "a", timestamp: 1 });
  const good2 = JSON.stringify({ seq: 2, type: "b", timestamp: 2 });
  writeFileSync(file, `${good1}\n{bad json}\n${good2}\n`, "utf8");

  assert.throws(() => log.readAfter(0, { toleratePartialTail: true }));
  assert.throws(() => log.readAfter(0));
  rmSync(dir, { recursive: true, force: true });
});

// ── RunMetaStore ──────────────────────────────────────────────────────────────
test("RunMetaStore：run.json 读写 + 状态更新补 endedAt", () => {
  const dir = tmp();
  const store = new RunMetaStore(join(dir, "run-1"));
  const meta = {
    schemaVersion: 2 as const,
    runId: "run-1",
    graphId: "g1",
    graphVersion: 3,
    branchId: "main",
    goal: { text: "做登录", source: "user_supplied" as const },
    status: "running" as const,
    createdAt: 100,
  };
  store.writeMeta(meta);
  assert.deepEqual(store.readMeta(), meta);

  const ended = store.updateStatus("completed", 250);
  assert.equal(ended.status, "completed");
  assert.equal(ended.endedAt, 250);

  const auto = store.updateStatus("failed");
  assert.equal(auto.status, "failed");
  assert.equal(typeof auto.endedAt, "number", "终态自动补 endedAt");
  rmSync(dir, { recursive: true, force: true });
});

test("RunMetaStore：goal 不猜（unknown 原样保留）", () => {
  const dir = tmp();
  const store = new RunMetaStore(join(dir, "run-2"));
  store.writeMeta({
    schemaVersion: 2,
    runId: "run-2",
    graphId: "g1",
    graphVersion: 1,
    branchId: "main",
    goal: { text: "", source: "unknown" },
    status: "pending",
    createdAt: 1,
  });
  assert.equal(store.readMeta()?.goal.source, "unknown");
  assert.equal(store.readMeta()?.goal.text, "");
  rmSync(dir, { recursive: true, force: true });
});

test("RunMetaStore：cost.json 读写 + 账单总计", () => {
  const dir = tmp();
  const store = new RunMetaStore(join(dir, "run-1"));
  const byNode = { w: cost(), j: cost({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, estimatedUsd: 0.25 }) };
  const totals = computeCostTotals(byNode);
  assert.equal(totals.totalUsd, 0.75);
  assert.equal(totals.totalTokens, (10 + 5 + 2) + (1 + 1 + 0));

  store.writeCost({ schemaVersion: 2, runId: "run-1", byNode, ...totals, updatedAt: 10 });
  const read = store.readCost()!;
  assert.equal(read.totalUsd, 0.75);
  assert.equal(read.byNode["w"]?.estimatedUsd, 0.5);
  rmSync(dir, { recursive: true, force: true });
});

test("RunMetaStore：损坏 run.json / cost.json → ArchiveCorruptError", () => {
  const dir = tmp();
  const store = new RunMetaStore(join(dir, "run-1"));
  writeFileSync(join(dir, "run-1", "run.json"), "{not json", "utf8");
  assert.throws(() => store.readMeta(), ArchiveCorruptError);

  const store2 = new RunMetaStore(join(dir, "run-2"));
  writeFileSync(join(dir, "run-2", "cost.json"), "{\"runId\":1}", "utf8");
  assert.throws(() => store2.readCost(), ArchiveCorruptError);
  rmSync(dir, { recursive: true, force: true });
});

test("WorkspaceCatalog.refreshGraphMeta：旧 workspace.json 落后 graph.json 时按磁盘轻拓扑校准 name/version", () => {
  const ws = tmp();
  const cat = new WorkspaceCatalog(ws);
  cat.init();
  cat.registerGraph({ graphId: "g", name: "旧名", profileTags: ["engineering"], version: 1 });
  const dir = join(ws, ".calcite", "graphs", "g");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "graph.json"),
    JSON.stringify({ id: "g", name: "新名", version: 4, nodes: {}, edges: {}, blackboard: {} }),
    "utf8",
  );
  assert.equal(cat.refreshGraphMeta(), true);
  const entry = cat.getGraph("g")!;
  assert.equal(entry.version, 4, "版本必须回归 graph.json");
  assert.equal(entry.name, "新名", "名称必须回归 graph.json");
  assert.ok((entry.updatedAt ?? 0) > 0, "updatedAt 跟随 graph.json mtime 刷新");
  assert.equal(cat.refreshGraphMeta(), false, "已对齐时不再写盘");
  rmSync(ws, { recursive: true, force: true });
});
