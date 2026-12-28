/**
 * @calcite/vcs 集成级单测：真实临时目录 + 真实 git init。
 *
 * 覆盖 AUDIT-REDTEAM-v2 的 P0-04 / P1-11~P1-19 / P1-43：
 * - 混合换行文件字节级快照/还原（core.autocrlf=true 环境下也不被改坏）；
 * - 主分支 .git/index、HEAD、git log 零污染；
 * - diff 同时给出 status + additions + deletions + patch；
 * - Worktree 并行合并成功 / 同文件冲突不破坏主工作区 / 非法 ref fail-loud；
 * - 非 Git 目录自动降级 CopyFallback 完成全闭环；
 * - Windows 文件名/Ref 非法字符拒绝。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeFileComponent,
  assertSafeRefComponent,
  CopyFallbackVcs,
  createWorkspaceVcs,
  GitShadowVcs,
  VcsError,
} from "@calcite/vcs";

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(t: { after: (fn: () => void) => void }, dir: string): void {
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
      /* Windows 句柄短暂未释放时由系统清理 */
    }
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitMaybe(cwd: string, args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: git(cwd, args) };
  } catch {
    return { ok: false, out: "" };
  }
}

/** 真实仓库：本地设置 autocrlf=true / symlinks=false，模拟最不友好的 Windows 默认环境。 */
function makeRepo(t: { after: (fn: () => void) => void }): string {
  const ws = tmp("calcite-vcs-git-");
  cleanup(t, ws);
  git(ws, ["init", "-q"]);
  git(ws, ["config", "user.name", "test"]);
  git(ws, ["config", "user.email", "test@example.com"]);
  git(ws, ["config", "core.autocrlf", "true"]);
  git(ws, ["config", "core.symlinks", "false"]);
  writeFileSync(join(ws, ".gitignore"), "node_modules/\n.calcite/\n");
  writeFileSync(join(ws, "keep.txt"), "keep\n");
  writeFileSync(join(ws, "mix.txt"), Buffer.from("a\r\nb\nc\r\n"));
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "secret.txt"), "do-not-snapshot");
  git(ws, ["add", "-A"]);
  git(ws, ["commit", "-qm", "init"]);
  return ws;
}

function indexBytes(ws: string): Buffer | undefined {
  const file = join(ws, ".git", "index");
  return existsSync(file) ? readFileSync(file) : undefined;
}

function statusOf(ws: string): string {
  return git(ws, ["status", "--porcelain"]);
}

function headOf(ws: string): string {
  return gitMaybe(ws, ["rev-parse", "HEAD"]).out || "<unborn>";
}

function logOf(ws: string): string {
  return gitMaybe(ws, ["log", "--format=%H", "-n", "5"]).out;
}

test("Git 快照/还原：混合换行字节级还原、零污染、backup 可找回", async (t) => {
  const ws = makeRepo(t);
  const vcs = new GitShadowVcs();
  assert.equal(await vcs.isGitRepo(ws), true);

  // 让工作区处于 dirty 状态：快照必须记录“当前工作区”，不是 HEAD。
  writeFileSync(join(ws, "keep.txt"), "keep-dirty\n");
  writeFileSync(join(ws, "mix.txt"), Buffer.from("A\r\nB\nC\r\n"));
  writeFileSync(join(ws, "notes.txt"), "note\n");

  // 先跑 status（Git 可能刷新 index 的 stat 缓存），再读 index 作为零污染基线。
  const statusBefore = statusOf(ws);
  const indexPathBefore = indexBytes(ws);
  const headBefore = headOf(ws);
  const logBefore = logOf(ws);

  const snap = await vcs.captureSnapshot(ws, { runId: "run-1", nodeUid: "n_001", phase: "before" });
  assert.match(snap, /^refs\/calcite\/snaps\/run-1\/n_001-before-\d+$/);
  const listed = git(ws, ["ls-tree", "-r", "--name-only", snap]).split("\n");
  assert.equal(listed.some((p) => p === ".calcite" || p.startsWith(".calcite/")), false, ".calcite 绝不进快照");
  assert.deepEqual(indexBytes(ws), indexPathBefore, "captureSnapshot 不得改 .git/index");
  assert.equal(headOf(ws), headBefore, "captureSnapshot 不得移动 HEAD");
  assert.equal(logOf(ws), logBefore, "captureSnapshot 不得写用户 reflog/commit");
  assert.equal(statusOf(ws), statusBefore, "captureSnapshot 不得改变工作区状态");

  const expected = {
    keep: readFileSync(join(ws, "keep.txt")),
    mix: readFileSync(join(ws, "mix.txt")),
    notes: readFileSync(join(ws, "notes.txt")),
  };

  // 写烂 3 个文件 + 新增垃圾 + 删除已跟踪文件。
  writeFileSync(join(ws, "keep.txt"), "GARBAGE");
  writeFileSync(join(ws, "mix.txt"), "GARBAGE");
  writeFileSync(join(ws, "notes.txt"), "GARBAGE");
  writeFileSync(join(ws, "junk.txt"), "junk");
  unlinkSync(join(ws, "keep.txt"));
  writeFileSync(join(ws, ".calcite", "junk-ignored.txt"), "ignored");

  const restore = await vcs.restoreSnapshot(ws, snap); // 默认 backup_dirty_first
  assert.ok(restore.backupSnapRef, "必须返回备份快照指针");
  assert.ok(readFileSync(join(ws, "keep.txt")).equals(expected.keep), "keep.txt 必须字节级还原");
  assert.ok(readFileSync(join(ws, "mix.txt")).equals(expected.mix), "混合换行 mix.txt 必须字节级还原");
  assert.ok(readFileSync(join(ws, "notes.txt")).equals(expected.notes), "notes.txt 必须字节级还原");
  assert.equal(existsSync(join(ws, "junk.txt")), false, "快照外垃圾文件必须被清理");
  assert.equal(
    readFileSync(join(ws, ".calcite", "junk-ignored.txt"), "utf8"),
    "ignored",
    "ignored 文件不在回滚范围，绝不能被误删",
  );

  assert.deepEqual(indexBytes(ws), indexPathBefore, "restoreSnapshot 不得改 .git/index");
  assert.equal(headOf(ws), headBefore, "restoreSnapshot 不得移动 HEAD");
  assert.equal(logOf(ws), logBefore, "restoreSnapshot 不得写用户 commit");
  assert.equal(statusOf(ws), statusBefore, "还原后工作区状态应与快照时一致");

  // backup 快照可找回被覆盖的“烂”内容。
  await vcs.restoreSnapshot(ws, restore.backupSnapRef, { mode: "hard" });
  assert.equal(readFileSync(join(ws, "mix.txt"), "utf8"), "GARBAGE");
  assert.equal(readFileSync(join(ws, "junk.txt"), "utf8"), "junk");
});

test("空仓库无 HEAD：可快照/还原，且不创建真实 .git/index", async (t) => {
  const ws = tmp("calcite-vcs-empty-");
  cleanup(t, ws);
  git(ws, ["init", "-q"]);
  writeFileSync(join(ws, "a.txt"), Buffer.from("A\r\nB\n"));
  const vcs = new GitShadowVcs();

  const snap = await vcs.captureSnapshot(ws, { runId: "run-empty", nodeUid: "n", phase: "before" });
  assert.equal(existsSync(join(ws, ".git", "index")), false, "capture 不得创建真实 index");
  assert.equal(headOf(ws), "<unborn>");

  writeFileSync(join(ws, "a.txt"), "bad");
  writeFileSync(join(ws, "junk.txt"), "junk");
  await vcs.restoreSnapshot(ws, snap, { mode: "hard" });
  assert.equal(readFileSync(join(ws, "a.txt")).toString("hex"), Buffer.from("A\r\nB\n").toString("hex"));
  assert.equal(existsSync(join(ws, "junk.txt")), false);
  assert.equal(existsSync(join(ws, ".git", "index")), false, "restore 同样不得创建真实 index");

  const cache = join(ws, ".calcite", "cache");
  if (existsSync(cache)) {
    assert.equal(
      readdirSync(cache).some((n) => n.startsWith("tmp-idx-")),
      false,
      "临时索引必须在 finally 清理",
    );
  }
});

test("diffSnapshots：status + additions + deletions + patch，含 rename", async (t) => {
  const ws = makeRepo(t);
  const vcs = new GitShadowVcs();
  const a = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "a", phase: "before" });

  writeFileSync(join(ws, "keep.txt"), "keep\nmore\n");
  unlinkSync(join(ws, "mix.txt"));
  writeFileSync(join(ws, "added.txt"), "new\n");
  renameSync(join(ws, ".gitignore"), join(ws, "renamed-ignore.txt"));

  const b = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "b", phase: "after" });
  const diff = await vcs.diffSnapshots(ws, a, b, { includePatch: true });
  const byPath = new Map(diff.map((d) => [d.path, d]));

  assert.deepEqual(byPath.get("keep.txt"), {
    path: "keep.txt",
    status: "modified",
    additions: 1,
    deletions: 0,
    patch: byPath.get("keep.txt")!.patch,
  });
  assert.equal(byPath.get("mix.txt")?.status, "deleted");
  assert.equal(byPath.get("added.txt")?.status, "added");
  assert.equal(byPath.get("added.txt")?.additions, 1);
  assert.equal(byPath.get("renamed-ignore.txt")?.status, "renamed");
  assert.match(byPath.get("keep.txt")!.patch!, /\+more/);
  assert.match(byPath.get("added.txt")!.patch!, /\+new/);
  assert.match(byPath.get("mix.txt")!.patch!, /-a/);
});

test("Worktree：并行不同文件无冲突合并；同文件冲突不破坏主工作区；非法 ref fail-loud", async (t) => {
  const ws = makeRepo(t);
  const vcs = new GitShadowVcs();
  const base = await vcs.captureSnapshot(ws, { runId: "run-wt", nodeUid: "base", phase: "before" });

  const w1 = await vcs.acquireWorktree(ws, { runId: "run-wt", nodeUid: "w1", baseSnapRef: base });
  const w2 = await vcs.acquireWorktree(ws, { runId: "run-wt", nodeUid: "w2", baseSnapRef: base });
  assert.notEqual(w1.dir, w2.dir);
  assert.ok(w1.dir.includes(".calcite"));

  writeFileSync(join(w1.dir, "from-w1.txt"), "w1\n");
  writeFileSync(join(w2.dir, "from-w2.txt"), "w2\n");
  assert.deepEqual((await vcs.mergeWorktree(ws, w1)).ok, true);
  assert.deepEqual((await vcs.mergeWorktree(ws, w2)).ok, true);
  assert.equal(readFileSync(join(ws, "from-w1.txt"), "utf8"), "w1\n");
  assert.equal(readFileSync(join(ws, "from-w2.txt"), "utf8"), "w2\n");

  // 同一文件同一行冲突：第一个成功，第二个必须返回 conflicts 且主工作区保持第一个结果。
  const w3 = await vcs.acquireWorktree(ws, { runId: "run-wt", nodeUid: "w3", baseSnapRef: base });
  const w4 = await vcs.acquireWorktree(ws, { runId: "run-wt", nodeUid: "w4", baseSnapRef: base });
  writeFileSync(join(w3.dir, "keep.txt"), "main-wins\n");
  writeFileSync(join(w4.dir, "keep.txt"), "node-loses\n");
  assert.deepEqual((await vcs.mergeWorktree(ws, w3)).ok, true);
  const conflict = await vcs.mergeWorktree(ws, w4);
  assert.equal(conflict.ok, false);
  assert.deepEqual(conflict.conflicts, ["keep.txt"]);
  assert.equal(readFileSync(join(ws, "keep.txt"), "utf8"), "main-wins\n", "冲突时主工作区绝不能被覆盖");

  await assert.rejects(
    () => vcs.restoreSnapshot(ws, "refs/calcite/snaps/nope", { mode: "hard" }),
    (err: unknown) => err instanceof VcsError && err.code === "snapshot_not_found",
  );
  await assert.rejects(
    () => vcs.restoreSnapshot(ws, "refs/heads/main", { mode: "hard" }),
    (err: unknown) => err instanceof VcsError && err.code === "unsafe_ref",
  );
  await assert.rejects(
    () => vcs.mergeWorktree(ws, { id: "does-not-exist", nodeUid: "x", dir: ws, branchName: "detached", baseSnapRef: base }),
    (err: unknown) => err instanceof VcsError && err.code === "unsupported",
  );
  await assert.rejects(
    () => vcs.acquireWorktree(ws, { runId: "run-wt", nodeUid: "bad-base", baseSnapRef: "refs/calcite/snaps/nope" }),
    (err: unknown) => err instanceof VcsError && err.code === "snapshot_not_found",
    "非法基线 ref 必须是明确错误，不能进入冲突流程",
  );

  for (const w of [w1, w2, w3, w4]) await vcs.releaseWorktree(ws, w);
  for (const w of [w1, w2, w3, w4]) assert.equal(existsSync(w.dir), false, `Worktree 应已释放：${w.dir}`);
});

test("pruneSnapshots：只删除不在保留集内的 refs/calcite/snaps/*", async (t) => {
  const ws = makeRepo(t);
  const vcs = new GitShadowVcs();
  const keep = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "keep", phase: "before" });
  const drop1 = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "drop1", phase: "before" });
  const drop2 = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "drop2", phase: "before" });

  const result = await vcs.pruneSnapshots(ws, new Set([keep]));
  assert.equal(result.pruned, 2);
  assert.equal(gitMaybe(ws, ["rev-parse", "--verify", "--quiet", keep]).ok, true);
  assert.equal(gitMaybe(ws, ["rev-parse", "--verify", "--quiet", drop1]).ok, false);
  assert.equal(gitMaybe(ws, ["rev-parse", "--verify", "--quiet", drop2]).ok, false);
});

test("CopyFallbackVcs：非 Git 目录自动降级，快照/还原/Diff/Prune 全闭环", async (t) => {
  const ws = tmp("calcite-vcs-copy-");
  cleanup(t, ws);
  writeFileSync(join(ws, "mix.txt"), Buffer.from("a\r\nb\nc\r\n"));
  writeFileSync(join(ws, "keep.txt"), "keep\n");
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "secret.txt"), "secret");

  const vcs = await createWorkspaceVcs(ws);
  assert.equal(vcs.kind, "copy_fallback");
  assert.equal(vcs.supportsParallelWriteIsolation, false);
  assert.ok(vcs instanceof CopyFallbackVcs);

  const a = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "a", phase: "before" });
  assert.match(a, /^copy:/);
  const expectedMix = readFileSync(join(ws, "mix.txt"));

  writeFileSync(join(ws, "mix.txt"), "bad");
  writeFileSync(join(ws, "keep.txt"), "keep\nmore\n");
  writeFileSync(join(ws, "added.txt"), "new\n");
  unlinkSync(join(ws, "keep.txt"));
  const b = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "b", phase: "after" });

  const diff = await vcs.diffSnapshots(ws, a, b, { includePatch: true });
  const byPath = new Map(diff.map((d) => [d.path, d]));
  assert.equal(byPath.get("mix.txt")?.status, "modified");
  assert.equal(byPath.get("keep.txt")?.status, "deleted");
  assert.equal(byPath.get("added.txt")?.status, "added");
  assert.equal(byPath.get("added.txt")?.additions, 1);
  assert.match(byPath.get("mix.txt")!.patch!, /-a/);
  assert.match(byPath.get("mix.txt")!.patch!, /\+bad/);

  const pruned = await vcs.pruneSnapshots(ws, new Set([a]));
  assert.equal(pruned.pruned, 1);
  await assert.rejects(
    () => vcs.diffSnapshots(ws, b, b),
    (err: unknown) => err instanceof VcsError && err.code === "snapshot_not_found",
  );

  const restore = await vcs.restoreSnapshot(ws, a);
  assert.ok(restore.backupSnapRef);
  assert.ok(readFileSync(join(ws, "mix.txt")).equals(expectedMix), "CopyFallback 必须字节级还原");
  assert.equal(readFileSync(join(ws, "keep.txt"), "utf8"), "keep\n");
  assert.equal(existsSync(join(ws, "added.txt")), false);
  assert.equal(readFileSync(join(ws, ".calcite", "secret.txt"), "utf8"), "secret", ".calcite 不参与快照/清理");

  await assert.rejects(
    () => vcs.acquireWorktree(ws, { runId: "r", nodeUid: "n", baseSnapRef: a }),
    (err: unknown) => err instanceof VcsError && err.code === "unsupported",
  );
});

test("CopyFallbackVcs：EBUSY 锁定文件被跳过并记入 manifest，restore 不删除 skipped", async (t) => {
  const ws = tmp("calcite-vcs-copy-lock-");
  cleanup(t, ws);
  writeFileSync(join(ws, "free.txt"), "free\n");
  writeFileSync(join(ws, "locked.bin"), "locked\n");
  mkdirSync(join(ws, ".calcite"), { recursive: true });
  writeFileSync(join(ws, ".calcite", "secret.txt"), "secret");
  // Chromium profile（Local State + LOCK）与 .venv-* 整目录不得进入快照（隐私与 313MB 扫描）。
  mkdirSync(join(ws, "edge-profile"), { recursive: true });
  writeFileSync(join(ws, "edge-profile", "Local State"), "{}");
  writeFileSync(join(ws, "edge-profile", "LOCK"), "lock");
  writeFileSync(join(ws, "edge-profile", "Cookies"), "secret-cookie");
  mkdirSync(join(ws, ".venv-lab"), { recursive: true });
  writeFileSync(join(ws, ".venv-lab", "pyvenv.cfg"), "home = x\n");
  // 无 LOCK 的 Edge 自动化 profile（CrashpadMetrics 常被浏览器独占）也必须整目录跳过。
  mkdirSync(join(ws, ".edge-cdp2"), { recursive: true });
  writeFileSync(join(ws, ".edge-cdp2", "Local State"), "{}");
  writeFileSync(join(ws, ".edge-cdp2", "CrashpadMetrics-active.pma"), "locked");

  const vcs = new CopyFallbackVcs();
  const lockedAbs = join(ws, "locked.bin");
  const originalReadFileSync = fs.readFileSync;
  // 模拟 Edge/Cookies/LOCK 被浏览器独占：仅对 locked.bin 注入 EBUSY（含退避后仍失败）。
  fs.readFileSync = ((
    path: unknown,
    ...rest: unknown[]
  ) => {
    if (String(path) === lockedAbs) {
      const err = new Error(`EBUSY: resource busy or locked, open '${lockedAbs}'`) as NodeJS.ErrnoException;
      err.code = "EBUSY";
      err.path = lockedAbs;
      throw err;
    }
    return (originalReadFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as unknown as typeof fs.readFileSync;
  syncBuiltinESMExports();

  let snap: string;
  try {
    snap = await vcs.captureSnapshot(ws, { runId: "r", nodeUid: "lock", phase: "before" });
  } finally {
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }

  assert.match(snap, /^copy:/, "锁定文件不得导致整次快照抛错");
  const id = snap.slice("copy:".length);
  const manifest = JSON.parse(
    readFileSync(join(ws, ".calcite", "cache", "copy-snaps", `${id}.json`), "utf8"),
  ) as {
    files: Record<string, unknown>;
    skipped?: Array<{ path: string; code: string }>;
  };
  assert.deepEqual(manifest.skipped, [{ path: "locked.bin", code: "EBUSY" }]);
  assert.ok(manifest.files["free.txt"], "可读文件仍必须进入快照");
  assert.equal(manifest.files["locked.bin"], undefined, "锁定文件不得伪装成已捕获");
  assert.equal(
    Object.keys(manifest.files).some(
      (p) =>
        p.startsWith("edge-profile/") ||
        p.startsWith(".venv-lab/") ||
        p.startsWith(".edge-cdp2/"),
    ),
    false,
    "Chromium/Edge profile 与 .venv-* 整目录必须跳过",
  );

  // restore：正常文件字节级还原，新增文件清理，skipped 文件必须原地保留。
  writeFileSync(join(ws, "free.txt"), "garbage");
  writeFileSync(join(ws, "new.txt"), "new");
  writeFileSync(join(ws, "locked.bin"), "locked-while-busy");
  const restore = await vcs.restoreSnapshot(ws, snap);
  assert.ok(restore.backupSnapRef);
  assert.equal(readFileSync(join(ws, "free.txt"), "utf8"), "free\n");
  assert.equal(existsSync(join(ws, "new.txt")), false);
  assert.equal(existsSync(join(ws, "locked.bin")), true, "skipped 路径不得被 restore 当成多余文件删除");
  assert.equal(readFileSync(join(ws, "locked.bin"), "utf8"), "locked-while-busy");
  assert.equal(existsSync(join(ws, "edge-profile", "Cookies")), true, "浏览器 profile 不得被 restore 清理");
  assert.equal(existsSync(join(ws, ".venv-lab", "pyvenv.cfg")), true, ".venv-* 不得被 restore 清理");
});

test("Ref/文件名安全校验：Windows ADS 冒号、..、@{、尾随点全部拒绝", () => {
  for (const bad of ["ws:eng", "a..b", "a@{b", "a b", "a~b", "a.lock", "a.", "a/b", "a\\b", "a?b"]) {
    assert.throws(() => assertSafeRefComponent(bad), VcsError, `应拒绝 ref 片段：${bad}`);
  }
  assert.doesNotThrow(() => assertSafeRefComponent("n_004_engineer"));
  assert.doesNotThrow(() => assertSafeRefComponent("pre-restore"));

  for (const bad of ["ws:eng", "a<b", "a>b", "a|b", "a?b", "a*b", "CON", "nul.txt", "trail.", "trail "]) {
    assert.throws(() => assertSafeFileComponent(bad), VcsError, `应拒绝文件名：${bad}`);
  }
  assert.doesNotThrow(() => assertSafeFileComponent("n_004_engineer.txt"));
});

test("快照 API 对非法 runId/nodeUid 立即 fail-loud（不生成半截 ref）", async (t) => {
  const ws = makeRepo(t);
  const vcs = new GitShadowVcs();
  await assert.rejects(
    () => vcs.captureSnapshot(ws, { runId: "a:b", nodeUid: "n", phase: "before" }),
    (err: unknown) => err instanceof VcsError && err.code === "unsafe_ref",
  );
  await assert.rejects(
    () => vcs.captureSnapshot(ws, { runId: "r", nodeUid: "a..b", phase: "before" }),
    (err: unknown) => err instanceof VcsError && err.code === "unsafe_ref",
  );
  assert.equal(gitMaybe(ws, ["for-each-ref", "--format=%(refname)", "refs/calcite/snaps/"]).out, "");
});
