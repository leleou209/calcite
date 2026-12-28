/** 产物域单元测试。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileArtifactStore } from "@calcite/artifacts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "calcite-art-"));
}

test("写/读/版本递增", async () => {
  const ws = tmp();
  const store = new FileArtifactStore(join(ws, "a"));
  const w1 = await store.write({ path: "o.txt", content: "v1" });
  assert.equal(w1.ok, true);
  assert.equal(w1.version, 1);
  const w2 = await store.write({ path: "o.txt", content: "v2" });
  assert.equal(w2.version, 2);
  assert.equal(await store.read("o.txt"), "v2");
  rmSync(ws, { recursive: true, force: true });
});

test("版本冲突：expectedVersion 不符即拒绝", async () => {
  const ws = tmp();
  const store = new FileArtifactStore(join(ws, "a"));
  await store.write({ path: "o.txt", content: "v1" });
  const conflict = await store.write({ path: "o.txt", content: "v2", expectedVersion: 0 });
  assert.equal(conflict.ok, false);
  assert.ok(conflict.conflict);
  assert.equal(await store.read("o.txt"), "v1", "冲突写入不得生效");
  rmSync(ws, { recursive: true, force: true });
});

test("路径穿越一律拒绝（相对/绝对/前缀绕过）", async () => {
  const ws = tmp();
  const store = new FileArtifactStore(join(ws, "a"));
  await assert.rejects(() => store.write({ path: "../evil.txt", content: "x" }));
  await assert.rejects(() => store.write({ path: "a_evil/../../evil.txt", content: "x" }));
  await assert.rejects(() => store.write({ path: "/etc/evil.txt", content: "x" }));
  await assert.rejects(() => store.write({ path: "C:\\evil.txt", content: "x" }));
  await assert.rejects(() => store.read("../evil.txt"));
  assert.equal(await store.read("../evil.txt").catch(() => "rejected"), "rejected");
  rmSync(ws, { recursive: true, force: true });
});

test("索引损坏 → 抛错（不静默重建）", () => {
  const ws = tmp();
  const root = join(ws, "a");
  const store = new FileArtifactStore(root);
  void store;
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, ".calcite-artifacts.json"), "{not json", "utf8");
  assert.throws(() => new FileArtifactStore(root));
  rmSync(ws, { recursive: true, force: true });
});

// ── v2：多版本 / 血缘 / Diff ─────────────────────────────────────────────────
test("v2：多版本写入后可读回任意历史版本", async () => {
  const ws = tmp();
  const store = new FileArtifactStore(join(ws, "a"));
  await store.write({ path: "doc.txt", content: "line1\nline2\nline3\n", producerNodeUid: "w1" });
  await store.write({ path: "doc.txt", content: "line1\nline2 changed\nline3\nline4\n", producerNodeUid: "w2" });
  await store.write({ path: "doc.txt", content: "line1\nline2 changed\nline3\nline4\nline5\n", producerNodeUid: "w2" });

  assert.deepEqual(store.listVersions("doc.txt"), [1, 2, 3]);
  assert.equal(await store.readVersion("doc.txt", 1), "line1\nline2\nline3\n");
  assert.equal(await store.readVersion("doc.txt", 2), "line1\nline2 changed\nline3\nline4\n");
  assert.equal(await store.read("doc.txt"), await store.readVersion("doc.txt", 3));
  assert.equal(await store.readVersion("doc.txt", 99), undefined);
  rmSync(ws, { recursive: true, force: true });
});

test("v2：生产者血缘索引（供 audit 四目校验消费）", async () => {
  const ws = tmp();
  const store = new FileArtifactStore(join(ws, "a"));
  await store.write({ path: "spec.md", content: "v1", producerNodeUid: "worker", branchId: "main", runId: "r1", entry: 1 });
  await store.write({ path: "spec.md", content: "v2", producerNodeUid: "worker", entry: 2 });
  await store.write({ path: "tests/t.ts", content: "t1", producerNodeUid: "judge", entry: 1 });

  const producers = store.listProducers();
  assert.equal(producers["spec.md"]?.producerNodeUid, "worker");
  assert.equal(producers["spec.md"]?.version, 2);
  assert.equal(typeof producers["spec.md"]?.updatedAt, "number");
  assert.equal(producers["tests/t.ts"]?.producerNodeUid, "judge");
  assert.deepEqual(Object.keys(producers).sort(), ["spec.md", "tests/t.ts"]);
  rmSync(ws, { recursive: true, force: true });
});

test("v2：diffVersions 输出统一 diff（---/+++/@@/-/+/上下文）", async () => {
  const ws = tmp();
  const store = new FileArtifactStore(join(ws, "a"));
  await store.write({ path: "f.txt", content: "a\nb\nc\nd\ne\nf\ng\n" });
  await store.write({ path: "f.txt", content: "a\nb\nC\nd\ne\nf\ng\nh\n" });

  const diff = await store.diffVersions("f.txt", 1, 2);
  const lines = diff.split("\n");
  assert.equal(lines[0], "--- a/f.txt");
  assert.equal(lines[1], "+++ b/f.txt");
  assert.ok(lines.some((l) => l.startsWith("@@")), "应含 hunk 头");
  assert.ok(lines.includes("-c"), "应标出被删行");
  assert.ok(lines.includes("+C"), "应标出新增行");
  assert.ok(lines.includes("+h"), "应标出追加行");
  assert.ok(lines.includes(" a"), "应保留上下文行");
  await assert.rejects(() => store.diffVersions("f.txt", 1, 99), /不存在/);
  rmSync(ws, { recursive: true, force: true });
});
