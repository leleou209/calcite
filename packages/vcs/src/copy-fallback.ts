/**
 * @calcite/vcs —— CopyFallbackVcs：非 Git 工作区的内容寻址快照。
 *
 * 不依赖任何 Git 命令：
 * - blob 池：`.calcite/cache/blobs/<sha256>`（相同内容自动去重）；
 * - 清单：`.calcite/cache/copy-snaps/<snapId>.json`（path → sha256/mode/size）；
 * - 排除 `.calcite/`、`.git/`、`node_modules/`、`dist/`（与 specs/02 §3.3 一致）。
 *
 * 边界：不支持 Worktree 并行隔离（`supportsParallelWriteIsolation=false`，
 * `acquireWorktree` 显式抛错，运行时据此把 readwrite 节点降级为串行）。
 * ignored 文件边界在 CopyFallback 下是“上述排除目录”；其余文件全部纳入。
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { resolveWithin, type FileDiffSummary, type MergeResult, type WorkspaceVcsPort, type WorktreeHandle } from "@calcite/contract";
import { assertSafeRelativePath, VcsError, withRetry } from "./git-exec.ts";

const EXCLUDED_DIRS = new Set([".calcite", ".git", "node_modules", "dist", ".electron-profile"]);
const EXCLUDED_DIR_PREFIXES = [".venv-", ".edge-", ".chrome-", ".chromium-"] as const;
const COPY_REF_PREFIX = "copy:";
const PATCH_LIMIT_BYTES = 512 * 1024;

interface FileRecord {
  sha256: string;
  mode: number;
  size: number;
  kind: "file" | "symlink";
  linkTarget?: string;
}

interface CopyManifest {
  schemaVersion: 1;
  id: string;
  createdAt: number;
  files: Record<string, FileRecord>;
  /**
   * 快照期间因 Windows 共享锁（EBUSY/EPERM/EACCES）暂时不可读而跳过的文件。
   * 这些路径视为“状态未知”：restore 时绝不删除，diff 时也不臆测增删。
   */
  skipped?: Array<{ path: string; code: string }>;
}

const SNAPSHOT_TRANSIENT_LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const SNAPSHOT_RETRY_DELAYS_MS = [20, 50, 100] as const;

function isTransientLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && SNAPSHOT_TRANSIENT_LOCK_CODES.has(code);
}

function transientLockCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** 同步短退避（浏览器/杀软短暂占用通常几十毫秒内释放；不引入异步时序变化）。 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 对可重试的共享锁错误做 20/50/100ms 退避，仍失败则抛给上层记录 skipped。 */
function withTransientLockRetry<T>(fn: () => T): T {
  let lastErr: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isTransientLockError(err)) throw err;
      lastErr = err;
      const delay = SNAPSHOT_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) throw lastErr;
      sleepSync(delay);
    }
  }
}

function assertCopyRef(ref: string): string {
  if (!ref.startsWith(COPY_REF_PREFIX)) {
    throw new VcsError("unsafe_ref", `CopyFallback 快照 ref 必须以 ${COPY_REF_PREFIX} 开头：${JSON.stringify(ref)}`);
  }
  const id = ref.slice(COPY_REF_PREFIX.length);
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === "." || id === "..") {
    throw new VcsError("unsafe_ref", `CopyFallback 快照 id 非法：${JSON.stringify(id)}`);
  }
  return id;
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isExcluded(rel: string): boolean {
  return rel
    .split("/")
    .some((p) => EXCLUDED_DIRS.has(p) || isExcludedDirectoryName(p));
}

/** Chromium/Edge `--user-data-dir` 根目录特征：同时存在 `Local State` 与 `LOCK`。 */
function isChromiumProfileRoot(abs: string): boolean {
  return existsSync(join(abs, "Local State")) && existsSync(join(abs, "LOCK"));
}

function isExcludedDirectoryName(name: string): boolean {
  return EXCLUDED_DIR_PREFIXES.some((prefix) => name.startsWith(prefix));
}

function walkFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isExcluded(childRel)) continue;
      const childAbs = join(abs, entry.name);
      if (entry.isDirectory()) {
        // 浏览器用户数据目录含 Cookies/History/LOCK，既阻塞读取又可能含隐私：整目录跳过。
        if (isExcludedDirectoryName(entry.name) || isChromiumProfileRoot(childAbs)) continue;
        visit(childAbs, childRel);
      } else out.push(childRel);
    }
  };
  visit(root, "");
  return out.sort();
}


function splitLines(bytes: Buffer): string[] {
  const text = bytes.toString("utf8");
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 行级 LCS（小文件精确；大文件退化为“全删全增”以避免 O(n*m) 爆内存）。 */
function diffLines(a: string[], b: string[]): { additions: number; deletions: number; ops: Array<{ type: " " | "-" | "+"; line: string }> } {
  if (a.length > 3000 || b.length > 3000) {
    return {
      additions: b.length,
      deletions: a.length,
      ops: [...a.map((line) => ({ type: "-" as const, line })), ...b.map((line) => ({ type: "+" as const, line }))],
    };
  }
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const ops: Array<{ type: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: " ", line: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ type: "-", line: a[i]! });
      i++;
    } else {
      ops.push({ type: "+", line: b[j]! });
      j++;
    }
  }
  while (i < n) ops.push({ type: "-", line: a[i++]! });
  while (j < m) ops.push({ type: "+", line: b[j++]! });
  return {
    additions: ops.filter((o) => o.type === "+").length,
    deletions: ops.filter((o) => o.type === "-").length,
    ops,
  };
}

function makePatch(
  path: string,
  ops: Array<{ type: " " | "-" | "+"; line: string }>,
  binary = false,
): { patch: string; truncated: boolean } {
  if (binary) return { patch: `Binary files a/${path} and b/${path} differ\n`, truncated: false };
  const before = ops.filter((o) => o.type !== "+").length;
  const after = ops.filter((o) => o.type !== "-").length;
  const header = `--- a/${path}\n+++ b/${path}\n@@ -1,${before} +1,${after} @@\n`;
  const body = ops.map((o) => `${o.type}${o.line}`).join("\n");
  const full = `${header}${body}${body ? "\n" : ""}`;
  const buf = Buffer.from(full, "utf8");
  if (buf.length > PATCH_LIMIT_BYTES) {
    return { patch: buf.subarray(0, PATCH_LIMIT_BYTES).toString("utf8"), truncated: true };
  }
  return { patch: full, truncated: false };
}

export class CopyFallbackVcs implements WorkspaceVcsPort {
  readonly kind = "copy_fallback" as const;
  readonly supportsParallelWriteIsolation = false;

  private cacheDir(workspaceDir: string): string {
    return join(workspaceDir, ".calcite", "cache");
  }
  private blobsDir(workspaceDir: string): string {
    return join(this.cacheDir(workspaceDir), "blobs");
  }
  private snapsDir(workspaceDir: string): string {
    return join(this.cacheDir(workspaceDir), "copy-snaps");
  }

  async isGitRepo(_workspaceDir?: string): Promise<boolean> {
    return false;
  }

  async captureSnapshot(
    workspaceDir: string,
    meta: { runId: string; nodeUid: string; phase: "before" | "after" },
  ): Promise<string> {
    const id = `${meta.runId}-${meta.nodeUid}-${meta.phase}-${Date.now()}-${randomUUID().slice(0, 8)}`
      .replace(/[^A-Za-z0-9._-]/g, "-");
    const blobs = this.blobsDir(workspaceDir);
    const snaps = this.snapsDir(workspaceDir);
    mkdirSync(blobs, { recursive: true });
    mkdirSync(snaps, { recursive: true });

    const files: Record<string, FileRecord> = {};
    const skipped: Array<{ path: string; code: string }> = [];
    for (const rel of walkFiles(workspaceDir)) {
      assertSafeRelativePath(rel, "快照路径");
      const abs = resolveWithin(workspaceDir, rel);
      try {
        const st = withTransientLockRetry(() => lstatSync(abs));
        if (st.isSymbolicLink()) {
          const target = withTransientLockRetry(() => readlinkSync(abs));
          const bytes = Buffer.from(target, "utf8");
          const hash = sha256(bytes);
          this.putBlob(blobs, hash, bytes);
          files[rel] = { sha256: hash, mode: st.mode, size: bytes.length, kind: "symlink", linkTarget: target };
        } else if (st.isFile()) {
          const bytes = withTransientLockRetry(() => readFileSync(abs));
          const hash = sha256(bytes);
          this.putBlob(blobs, hash, bytes);
          files[rel] = { sha256: hash, mode: st.mode, size: bytes.length, kind: "file" };
        }
      } catch (err) {
        // 快照是“运行前备份”，浏览器 profile / 杀软短暂持有共享锁时绝不能拖垮 Agent。
        // 仅对可重试的共享锁错误跳过并记录；真正的 IO/损坏错误继续 fail-loud。
        if (!isTransientLockError(err)) throw err;
        skipped.push({ path: rel, code: transientLockCode(err) ?? "UNKNOWN" });
      }
    }

    const manifest: CopyManifest = {
      schemaVersion: 1,
      id,
      createdAt: Date.now(),
      files,
      ...(skipped.length > 0 ? { skipped } : {}),
    };
    this.writeJsonAtomic(join(snaps, `${id}.json`), manifest);
    return `${COPY_REF_PREFIX}${id}`;
  }

  async restoreSnapshot(
    workspaceDir: string,
    snapRef: string,
    opts: { mode?: "hard" | "backup_dirty_first" } = {},
  ): Promise<{ backupSnapRef?: string }> {
    const id = assertCopyRef(snapRef);
    const manifest = this.readManifest(workspaceDir, id);
    const mode = opts.mode ?? "backup_dirty_first";
    let backupSnapRef: string | undefined;
    if (mode === "backup_dirty_first") {
      backupSnapRef = await this.captureSnapshot(workspaceDir, {
        runId: "safety",
        nodeUid: "pre-restore",
        phase: "before",
      });
    }

    const target = new Set(Object.keys(manifest.files));
    const skipped = new Set((manifest.skipped ?? []).map((entry) => entry.path));
    for (const [rel, rec] of Object.entries(manifest.files)) {
      // 旧版清单可能包含当时尚未排除的浏览器 profile；restore 不得触碰，否则会撞上 EBUSY。
      if (isExcluded(rel)) continue;
      const safe = assertSafeRelativePath(rel, "快照路径");
      const abs = resolveWithin(workspaceDir, safe);
      this.ensureAncestors(workspaceDir, abs);
      mkdirSync(dirname(abs), { recursive: true });
      this.removeIfExists(abs);
      if (rec.kind === "symlink") {
        try {
          symlinkSync(rec.linkTarget ?? "", abs, "file");
        } catch (err) {
          throw new VcsError(
            "unsupported",
            `CopyFallback 还原符号链接失败：${rel}（${(err as Error).message}）`,
          );
        }
      } else {
        const bytes = this.readBlob(workspaceDir, rec.sha256);
        this.writeBytesAtomic(abs, bytes);
        if (process.platform !== "win32") {
          try {
            chmodSync(abs, rec.mode & 0o777);
          } catch {
            /* best effort */
          }
        }
      }
    }

    for (const rel of walkFiles(workspaceDir)) {
      // skipped = 快照时因共享锁未能捕获的文件：状态未知，restore 绝不删除。
      if (target.has(rel) || skipped.has(rel)) continue;
      const safe = assertSafeRelativePath(rel, "清理路径");
      this.removeIfExists(resolveWithin(workspaceDir, safe));
    }

    return backupSnapRef ? { backupSnapRef } : {};
  }

  async diffSnapshots(
    workspaceDir: string,
    snapA: string,
    snapB: string,
    opts: { includePatch?: boolean } = {},
  ): Promise<FileDiffSummary[]> {
    const a = this.readManifest(workspaceDir, assertCopyRef(snapA));
    const b = this.readManifest(workspaceDir, assertCopyRef(snapB));
    const paths = [...new Set([...Object.keys(a.files), ...Object.keys(b.files)])].sort();
    const skipped = new Set([
      ...(a.skipped ?? []).map((entry) => entry.path),
      ...(b.skipped ?? []).map((entry) => entry.path),
    ]);
    const out: FileDiffSummary[] = [];

    for (const path of paths) {
      // 任一侧因共享锁未捕获 → 状态未知，不臆测 added/deleted/modified。
      if (skipped.has(path)) continue;
      const fa = a.files[path];
      const fb = b.files[path];
      if (!fa) {
        out.push(this.summaryFor(path, "added", workspaceDir, fb, opts.includePatch, undefined));
      } else if (!fb) {
        out.push(this.summaryFor(path, "deleted", workspaceDir, fa, opts.includePatch, undefined));
      } else if (fa.sha256 !== fb.sha256 || fa.kind !== fb.kind) {
        out.push(this.summaryFor(path, "modified", workspaceDir, fb, opts.includePatch, fa));
      }
    }
    return out;
  }

  private summaryFor(
    path: string,
    status: FileDiffSummary["status"],
    workspaceDir: string,
    after: FileRecord | undefined,
    includePatch: boolean | undefined,
    before: FileRecord | undefined,
  ): FileDiffSummary {
    const beforeBytes = before ? this.recordBytes(workspaceDir, before) : Buffer.alloc(0);
    const afterBytes = after ? this.recordBytes(workspaceDir, after) : Buffer.alloc(0);
    const binary = beforeBytes.includes(0) || afterBytes.includes(0);
    const diff = binary
      ? { additions: 0, deletions: 0, ops: [] as Array<{ type: " " | "-" | "+"; line: string }> }
      : diffLines(splitLines(beforeBytes), splitLines(afterBytes));
    const summary: FileDiffSummary = {
      path,
      status,
      additions: status === "deleted" ? 0 : diff.additions,
      deletions: status === "added" ? 0 : diff.deletions,
    };
    if (includePatch) {
      const p = makePatch(path, diff.ops, binary);
      summary.patch = p.patch;
      if (p.truncated) summary.truncated = true;
    }
    return summary;
  }

  async pruneSnapshots(workspaceDir: string, keepSnapRefs: Set<string>): Promise<{ pruned: number }> {
    const dir = this.snapsDir(workspaceDir);
    if (!existsSync(dir)) return { pruned: 0 };
    const keepIds = new Set([...keepSnapRefs].map((r) => (r.startsWith(COPY_REF_PREFIX) ? r.slice(COPY_REF_PREFIX.length) : r)));
    let pruned = 0;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      if (keepIds.has(id) || keepIds.has(`${COPY_REF_PREFIX}${id}`)) continue;
      await withRetry(() => unlinkSync(join(dir, name)));
      pruned++;
    }
    return { pruned };
  }

  async acquireWorktree(
    _workspaceDir?: string,
    _req?: { runId: string; nodeUid: string; baseSnapRef: string },
  ): Promise<WorktreeHandle> {
    throw new VcsError(
      "unsupported",
      "CopyFallbackVcs 不支持 Worktree 并行隔离；运行时必须把同批 readwrite 节点降级为串行。",
    );
  }

  async mergeWorktree(_workspaceDir?: string, _handle?: WorktreeHandle): Promise<MergeResult> {
    throw new VcsError("unsupported", "CopyFallbackVcs 不支持 Worktree 合并。");
  }

  async releaseWorktree(_workspaceDir?: string, _handle?: WorktreeHandle): Promise<void> {
    throw new VcsError("unsupported", "CopyFallbackVcs 不支持 Worktree 释放。");
  }

  // ── 内部 ──────────────────────────────────────────────────

  private readManifest(workspaceDir: string, id: string): CopyManifest {
    const file = join(this.snapsDir(workspaceDir), `${id}.json`);
    if (!existsSync(file)) throw new VcsError("snapshot_not_found", `CopyFallback 快照不存在：${id}`);
    const raw = JSON.parse(readFileSync(file, "utf8")) as CopyManifest;
    if (raw.schemaVersion !== 1 || !raw.files) {
      throw new VcsError("corrupt_snapshot", `CopyFallback 清单损坏：${file}`);
    }
    return raw;
  }

  private putBlob(dir: string, hash: string, bytes: Buffer): void {
    const file = join(dir, hash);
    if (existsSync(file)) return;
    this.writeBytesAtomic(file, bytes);
  }

  private readBlob(workspaceDir: string, hash: string): Buffer {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new VcsError("corrupt_snapshot", `非法 blob hash：${hash}`);
    const file = join(this.blobsDir(workspaceDir), hash);
    if (!existsSync(file)) throw new VcsError("corrupt_snapshot", `blob 缺失：${hash}`);
    return readFileSync(file);
  }

  private recordBytes(workspaceDir: string, rec: FileRecord): Buffer {
    if (rec.kind === "symlink") return Buffer.from(rec.linkTarget ?? "", "utf8");
    return this.readBlob(workspaceDir, rec.sha256);
  }

  private writeJsonAtomic(file: string, value: unknown): void {
    this.writeBytesAtomic(file, Buffer.from(JSON.stringify(value), "utf8"));
  }

  private writeBytesAtomic(file: string, bytes: Buffer): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = join(dirname(file), `.tmp-${process.pid}-${randomUUID()}`);
    writeFileSync(tmp, bytes);
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        renameSync(tmp, file);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!code || !["EBUSY", "EPERM", "EACCES"].includes(code)) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (attempt + 1));
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw new VcsError("git_failed", `CopyFallback 原子写失败：${file}`);
  }

  private ensureAncestors(dir: string, file: string): void {
    const parts = file.slice(dir.length + 1).split(/[\\/]/);
    let current = dir;
    for (let i = 0; i < parts.length - 1; i++) {
      current = join(current, parts[i]!);
      if (!existsSync(current)) {
        mkdirSync(current);
        continue;
      }
      const st = lstatSync(current);
      if (!st.isDirectory() || st.isSymbolicLink()) this.removeIfExists(current);
    }
  }

  private removeIfExists(abs: string): void {
    if (!existsSync(abs)) return;
    const st = lstatSync(abs);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      rmSync(abs, { recursive: true, force: true });
    } else {
      unlinkSync(abs);
    }
  }
}
