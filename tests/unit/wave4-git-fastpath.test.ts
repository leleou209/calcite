/** Wave 4 · W4-4 Windows Git 快照 stat-hash 快路径 + diff-aware 还原 + 单次 diff。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { GitShadowVcs } from "@calcite/vcs";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(ws: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: ws, stdio: "ignore" });
}

function sha1File(path: string): string {
  return createHash("sha1").update(readFileSync(path)).digest("hex");
}

function cacheFile(ws: string): string {
  return join(ws, ".calcite", "cache", "stat-hash.json");
}

test("stat-hash 缓存：落盘、二次命中、修改单文件精确重算且字节无损", async () => {
  const ws = tmp("w4-cache-");
  try {
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "w4@localhost");
    git(ws, "config", "user.name", "w4");
    writeFileSync(join(ws, "a.txt"), "alpha\n");
    writeFileSync(join(ws, "b.txt"), "line1\r\nline2\r\n"); // 混合 CRLF
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "-m", "init");

    const vcs = new GitShadowVcs();
    const tree1 = await vcs.captureTree(ws);
    assert.ok(existsSync(cacheFile(ws)), "首次快照应写入 stat-hash 缓存");
    const cache1 = JSON.parse(readFileSync(cacheFile(ws), "utf8"));
    assert.equal(cache1.entries["a.txt"].hash.length, 40);
    const aMtimeBefore = cache1.entries["a.txt"].mtimeMs;

    // 无改动二次快照：同 tree，且未重写缓存文件（命中路径不 spawn git hash-object）。
    const tree2 = await vcs.captureTree(ws);
    assert.equal(tree2, tree1);
    const cache2 = JSON.parse(readFileSync(cacheFile(ws), "utf8"));
    assert.equal(cache2.entries["a.txt"].mtimeMs, aMtimeBefore);

    // 只改 b.txt：a.txt 缓存条目保持（命中），b.txt 精确重算。
    writeFileSync(join(ws, "b.txt"), "line1\r\nCHANGED\r\n");
    const tree3 = await vcs.captureTree(ws);
    assert.notEqual(tree3, tree1);
    const cache3 = JSON.parse(readFileSync(cacheFile(ws), "utf8"));
    assert.equal(cache3.entries["a.txt"].mtimeMs, aMtimeBefore, "未改动文件必须命中缓存");
    assert.notEqual(cache3.entries["b.txt"].hash, cache2.entries["b.txt"].hash);

    // 字节级无损：CRLF 原样保留。
    assert.equal(readFileSync(join(ws, "b.txt"), "utf8"), "line1\r\nCHANGED\r\n");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("缓存损坏 / 对象缺失自动回退重算，不产生悬空 hash", async () => {
  const ws = tmp("w4-fallback-");
  try {
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "w4@localhost");
    git(ws, "config", "user.name", "w4");
    writeFileSync(join(ws, "x.txt"), "xxx\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "-m", "init");
    const vcs = new GitShadowVcs();

    // 1) 缓存文件损坏 → 静默重建。
    mkdirSync(join(ws, ".calcite", "cache"), { recursive: true });
    writeFileSync(cacheFile(ws), "{not json", "utf8");
    const tree1 = await vcs.captureTree(ws);
    assert.ok(existsSync(cacheFile(ws)));

    // 2) 冷加载时缓存指向不存在的对象 → cat-file 校验后回退重算。
    const stale = { version: 1, entries: { "x.txt": { mtimeMs: lstatSync(join(ws, "x.txt")).mtimeMs, size: 4, mode: "100644", hash: "0".repeat(40) } } };
    writeFileSync(cacheFile(ws), JSON.stringify(stale), "utf8");
    const vcs2 = new GitShadowVcs();
    const tree2 = await vcs2.captureTree(ws);
    assert.equal(tree2, tree1, "悬空缓存必须回退到真实 hash");
    const after = JSON.parse(readFileSync(cacheFile(ws), "utf8"));
    assert.notEqual(after.entries["x.txt"].hash, "0".repeat(40));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("restoreSnapshot：未改动文件 inode/mtime 不变，改动文件字节级还原，多余文件删除", async () => {
  const ws = tmp("w4-restore-");
  try {
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "w4@localhost");
    git(ws, "config", "user.name", "w4");
    writeFileSync(join(ws, "keep.txt"), "keep\n");
    writeFileSync(join(ws, "change.txt"), "original\n");
    writeFileSync(join(ws, "extra.txt"), "extra\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "-m", "init");

    const vcs = new GitShadowVcs();
    const snap = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "n", phase: "before" });

    const keepBefore = lstatSync(join(ws, "keep.txt"));
    // 改动一个文件 + 新增一个多余文件。
    writeFileSync(join(ws, "change.txt"), "CORRUPTED\n");
    writeFileSync(join(ws, "new.txt"), "new\n");

    await vcs.restoreSnapshot(ws, snap, { mode: "hard" });

    const keepAfter = lstatSync(join(ws, "keep.txt"));
    assert.equal(keepAfter.ino, keepBefore.ino, "未改动文件不得被重写（inode 不变）");
    assert.equal(keepAfter.mtimeMs, keepBefore.mtimeMs, "未改动文件 mtime 不变");
    assert.equal(readFileSync(join(ws, "change.txt"), "utf8"), "original\n");
    assert.equal(existsSync(join(ws, "new.txt")), false, "多余文件必须删除");
    assert.equal(readFileSync(join(ws, "extra.txt"), "utf8"), "extra\n");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("diffSnapshots({includePatch})：新增/修改/删除/重命名批量 patch 精确拆分", async () => {
  const ws = tmp("w4-diff-");
  try {
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "w4@localhost");
    git(ws, "config", "user.name", "w4");
    writeFileSync(join(ws, "mod.txt"), "v1\n");
    writeFileSync(join(ws, "del.txt"), "delete me\n");
    writeFileSync(join(ws, "ren.txt"), "rename body\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "-m", "init");
    const vcs = new GitShadowVcs();
    const snapA = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "n", phase: "before" });

    writeFileSync(join(ws, "mod.txt"), "v2 changed\n");
    rmSync(join(ws, "del.txt"));
    git(ws, "mv", "ren.txt", "renamed.txt");
    writeFileSync(join(ws, "add.txt"), "added\n");

    const snapB = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "n", phase: "after" });
    const diffs = await vcs.diffSnapshots(ws, snapA, snapB, { includePatch: true });

    const byPath = new Map(diffs.map((d) => [d.path, d]));
    assert.equal(byPath.get("mod.txt")?.status, "modified");
    assert.equal(byPath.get("add.txt")?.status, "added");
    assert.equal(byPath.get("del.txt")?.status, "deleted");
    const rename = diffs.find((d) => d.status === "renamed");
    assert.ok(rename, "应识别重命名");
    assert.equal(rename!.path, "renamed.txt");

    for (const diff of diffs) {
      assert.ok(diff.patch && diff.patch.includes("diff --git"), `${diff.path} 应有 patch`);
    }
    assert.ok(byPath.get("mod.txt")!.patch!.includes("v2 changed"));
    assert.ok(byPath.get("add.txt")!.patch!.includes("added"));
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("字节级 CRLF 还原：混合换行文件经快照/还原 100% 字节一致", async () => {
  const ws = tmp("w4-crlf-");
  try {
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "w4@localhost");
    git(ws, "config", "user.name", "w4");
    const crlf = "a\r\nb\r\nc\r\n";
    const lf = "a\nb\nc\n";
    writeFileSync(join(ws, "crlf.txt"), crlf);
    writeFileSync(join(ws, "lf.txt"), lf);
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "-m", "init");

    const vcs = new GitShadowVcs();
    const snap = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "n", phase: "before" });
    writeFileSync(join(ws, "crlf.txt"), "corrupted\n");
    writeFileSync(join(ws, "lf.txt"), "corrupted\n");
    await vcs.restoreSnapshot(ws, snap, { mode: "hard" });

    assert.equal(readFileSync(join(ws, "crlf.txt"), "utf8"), crlf, "CRLF 字节级还原");
    assert.equal(readFileSync(join(ws, "lf.txt"), "utf8"), lf, "LF 字节级还原");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("零污染 .git/index：快照/还原前后 index 不变，且 .calcite 不入快照树", async () => {
  const ws = tmp("w4-index-");
  try {
    git(ws, "init", "-q");
    git(ws, "config", "user.email", "w4@localhost");
    git(ws, "config", "user.name", "w4");
    writeFileSync(join(ws, "a.txt"), "a\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "-m", "init");
    const indexPath = join(ws, ".git", "index");
    const before = sha1File(indexPath);

    const vcs = new GitShadowVcs();
    const snap = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "n", phase: "before" });
    assert.equal(sha1File(indexPath), before, "快照不得污染用户 .git/index");

    // .calcite 缓存存在且受保护。
    assert.ok(existsSync(cacheFile(ws)));
    writeFileSync(join(ws, "a.txt"), "changed\n");
    await vcs.restoreSnapshot(ws, snap, { mode: "hard" });
    assert.equal(sha1File(indexPath), before, "还原不得污染用户 .git/index");

    const entries = await vcs.readTreeEntries(ws, snap);
    assert.equal(entries.some((entry) => entry.path.startsWith(".calcite")), false, ".calcite 不得进入快照树");
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
