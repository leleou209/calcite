/**
 * @calcite/vcs —— GitShadowVcs：私有 refs 快照、真字节级还原、Diff 与 GC。
 *
 * 设计要点（吸收 AUDIT-REDTEAM-v2 P0-04/P1-11~P1-19/P1-43）：
 * 1. **不走 git add / read-tree -u**：`git add` 会应用 core.autocrlf 与 .gitattributes
 *    clean filter，混合换行文件被规范化后再 checkout 就回不到原字节。这里用
 *    `git hash-object -w --no-filters` 直接写入工作区原始字节，再用独立临时索引
 *    `git update-index --index-info` + `git write-tree` 建树。
 * 2. **绝不碰用户 .git/index / HEAD**：临时索引位于 `.calcite/cache/tmp-idx-<uuid>`，
 *    finally 必删除；commit 只通过 `commit-tree` + `update-ref refs/calcite/snaps/...`。
 * 3. **还原也不走 checkout**：`git ls-tree -r` + `git cat-file --batch` 拿原始 blob，
 *    逐文件原字节写回；多余的非忽略文件按“目标树集合差”删除，双保险禁止 `.git`/`.calcite`。
 * 4. ignored 文件（.env、dist、node_modules…）不在快照范围：这是与“字节级”并存的
 *    显式边界，调用方/报告必须如实展示，绝不假装能回滚它们。
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveWithin, type FileDiffSummary, type MergeResult, type WorkspaceVcsPort, type WorktreeHandle } from "@calcite/contract";
import {
  assertSafeRelativePath,
  assertSafeRefComponent,
  assertSafeSnapRef,
  isGitWorktreeRoot,
  isProtectedPath,
  runGit,
  runGitText,
  VcsError,
  withRetry,
} from "./git-exec.ts";
import { WorktreeManager, type GitShadowInternals, type WorktreeOptions } from "./worktree.ts";

export interface GitShadowVcsOptions {
  worktree?: WorktreeOptions;
}

interface TreeEntry {
  mode: string;
  hash: string;
  path: string;
}

interface HashEntry {
  mode: string;
  hash: string;
}

const PATCH_LIMIT_BYTES = 512 * 1024;

/** stat-hash 缓存条目（relPath →  Stat + blob hash）。 */
interface StatHashEntry {
  mtimeMs: number;
  size: number;
  mode: string;
  hash: string;
}

interface StatHashCacheFile {
  version: 1;
  entries: Record<string, StatHashEntry>;
}

const STAT_CACHE_LIMIT = 20000;

function emptyTree(): string {
  return "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

export function isSubPath(root: string, candidate: string): boolean {
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const a = caseInsensitive ? resolve(root).toLowerCase() : resolve(root);
  const b = caseInsensitive ? resolve(candidate).toLowerCase() : resolve(candidate);
  const rel = relative(a, b);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export class GitShadowVcs implements WorkspaceVcsPort, GitShadowInternals {
  readonly kind = "git" as const;
  readonly supportsParallelWriteIsolation = true;

  private readonly worktrees: WorktreeManager;
  /** stat-hash 快路径缓存（workspaceDir → relPath → {stat, hash}）。 */
  private readonly statCaches = new Map<string, Map<string, StatHashEntry>>();
  /** 已完成冷加载校验的工作区（R3）。 */
  private readonly statCacheVerified = new Set<string>();

  constructor(opts: GitShadowVcsOptions = {}) {
    this.worktrees = new WorktreeManager(this, opts.worktree);
  }

  async isGitRepo(workspaceDir: string): Promise<boolean> {
    return isGitWorktreeRoot(workspaceDir);
  }

  // ── 快照 ────────────────────────────────────────────────────

  async captureSnapshot(
    workspaceDir: string,
    meta: { runId: string; nodeUid: string; phase: "before" | "after" },
  ): Promise<string> {
    assertSafeRefComponent(meta.runId, "runId");
    assertSafeRefComponent(meta.nodeUid, "nodeUid");
    assertSafeRefComponent(meta.phase, "phase");
    const tree = await this.captureTree(workspaceDir);
    const message = `calcite-snap run=${meta.runId} node=${meta.nodeUid} phase=${meta.phase}`;
    const commit = await this.createCommit(workspaceDir, tree, message);
    return this.createSnapshotRef(workspaceDir, meta.runId, meta.nodeUid, meta.phase, commit);
  }

  /** 仅建树、不建 commit/ref（merge 预演与主工作区基线使用）。 */
  async captureTree(workspaceDir: string): Promise<string> {
    const paths = await this.listWorktreePaths(workspaceDir);
    if (paths.length === 0) return emptyTree();
    for (const path of paths) assertSafeRelativePath(path, "快照路径");
    const hashes = await this.hashPaths(workspaceDir, paths);
    const entries: HashEntry[] = paths.map((path) => {
      const entry = hashes.get(path);
      if (!entry) throw new VcsError("concurrent_modification", `文件在快照期间消失：${path}`);
      return entry;
    });
    // 以 path 为键组装 index-info（mode + hash + path）。
    const indexInfo = paths
      .map((path, i) => `${entries[i]!.mode} ${entries[i]!.hash} 0\t${path}\0`)
      .join("");
    return this.writeTree(workspaceDir, indexInfo);
  }

  /** 创建私有 ref（唯一化：同一毫秒重复时追加 -1/-2…）。 */
  async createSnapshotRef(
    workspaceDir: string,
    runId: string,
    nodeUid: string,
    phase: string,
    commit: string,
  ): Promise<string> {
    const base = `refs/calcite/snaps/${runId}/${nodeUid}-${phase}-${Date.now()}`;
    for (let i = 0; i < 50; i++) {
      const ref = i === 0 ? base : `${base}-${i}`;
      assertSafeSnapRef(ref);
      const exists = await runGitText(workspaceDir, ["rev-parse", "--verify", "--quiet", ref], { allowFailure: true });
      if (exists.code !== 0) {
        await runGit(workspaceDir, ["update-ref", ref, commit]);
        return ref;
      }
    }
    throw new VcsError("unsafe_ref", `无法分配唯一快照 ref：${base}`);
  }

  async createCommit(workspaceDir: string, tree: string, message: string): Promise<string> {
    const head = await runGitText(workspaceDir, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
    const args = ["commit-tree", tree];
    if (head.code === 0 && head.stdout.trim()) args.push("-p", head.stdout.trim());
    args.push("-m", message);
    const out = await runGitText(workspaceDir, args);
    const commit = out.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) {
      throw new VcsError("git_failed", `commit-tree 返回非法对象：${JSON.stringify(commit)}`);
    }
    return commit;
  }

  // ── 还原 ────────────────────────────────────────────────────

  async restoreSnapshot(
    workspaceDir: string,
    snapRef: string,
    opts: { mode?: "hard" | "backup_dirty_first" } = {},
  ): Promise<{ backupSnapRef?: string }> {
    assertSafeSnapRef(snapRef);
    const verify = await runGitText(workspaceDir, ["rev-parse", "--verify", `${snapRef}^{tree}`], {
      allowFailure: true,
    });
    if (verify.code !== 0) {
      throw new VcsError("snapshot_not_found", `快照不存在或不是 tree-ish：${snapRef}`);
    }

    const mode = opts.mode ?? "backup_dirty_first";
    let backupSnapRef: string | undefined;
    if (mode === "backup_dirty_first") {
      backupSnapRef = await this.captureSnapshot(workspaceDir, {
        runId: "safety",
        nodeUid: "pre-restore",
        phase: "before",
      });
    }

    const entries = await this.readTreeEntries(workspaceDir, snapRef);
    const target = new Set(entries.map((e) => e.path));

    // 目标路径的祖先若是文件/符号链接，先移除，否则 mkdir 会失败。
    for (const entry of entries) {
      this.ensureAncestorsAreDirs(workspaceDir, entry.path);
    }

    // Diff-Aware（W4-4）：仅重写内容/mode 变化或缺失的目标文件；未改动文件保持原 inode/mtime。
    const existing: string[] = [];
    for (const entry of entries) {
      if (this.lstatSafe(join(workspaceDir, entry.path))) existing.push(entry.path);
    }
    const currentMap = existing.length > 0
      ? await this.hashPaths(workspaceDir, existing)
      : new Map<string, HashEntry>();
    const toWrite: TreeEntry[] = [];
    for (const entry of entries) {
      const cur = currentMap.get(entry.path);
      if (cur && cur.mode === entry.mode && cur.hash === entry.hash) continue;
      toWrite.push(entry);
    }

    if (toWrite.length > 0) {
      const unique = [...new Map(toWrite.map((e) => [e.hash, e])).values()];
      const blobs = await this.readBlobs(workspaceDir, unique.map((e) => e.hash));
      for (const entry of toWrite) {
        const bytes = blobs.get(entry.hash);
        if (!bytes) throw new VcsError("corrupt_snapshot", `快照 blob 缺失：${entry.hash} (${entry.path})`);
        await this.writeBlobExact(workspaceDir, entry.path, entry.mode, bytes);
        this.recordStatHash(workspaceDir, entry.path, { mode: entry.mode, hash: entry.hash });
      }
      this.saveStatCache(workspaceDir);
    }

    // 删除“工作区有、目标树没有”的非忽略文件。枚举走 Git（--cached + --others --exclude-standard），
    // 因此 ignored 文件天然不在删除范围（P1-43 的显式边界）。
    const current = await this.listWorktreePaths(workspaceDir);
    for (const path of current) {
      if (target.has(path)) continue;
      await this.removeWorktreePath(workspaceDir, path);
    }

    return backupSnapRef ? { backupSnapRef } : {};
  }

  // ── Diff ────────────────────────────────────────────────────

  async diffSnapshots(
    workspaceDir: string,
    snapA: string,
    snapB: string,
    opts: { includePatch?: boolean } = {},
  ): Promise<FileDiffSummary[]> {
    assertSafeSnapRef(snapA);
    assertSafeSnapRef(snapB);
    for (const ref of [snapA, snapB]) {
      const verify = await runGitText(workspaceDir, ["rev-parse", "--verify", `${ref}^{tree}`], { allowFailure: true });
      if (verify.code !== 0) throw new VcsError("snapshot_not_found", `快照不存在：${ref}`);
    }

    const statusOut = await runGit(workspaceDir, ["diff", "--name-status", "-z", snapA, snapB]);
    const numstatOut = await runGit(workspaceDir, ["diff", "--numstat", "-z", snapA, snapB]);
    const statuses = parseNameStatusZ(statusOut.stdout);
    const numstats = parseNumstatZ(numstatOut.stdout);

    const summaries = new Map<string, FileDiffSummary & { oldPath?: string }>();
    for (const [path, info] of statuses) {
      const nums = numstats.get(path) ?? numstats.get(info.oldPath ?? "");
      summaries.set(path, {
        path,
        status: info.status,
        additions: nums?.additions ?? 0,
        deletions: nums?.deletions ?? 0,
        oldPath: info.oldPath,
      });
    }

    if (opts.includePatch) {
      // 单次 git diff 批量取 patch（将 N 次 spawn 压为 1 次）。
      const patchOut = await runGit(
        workspaceDir,
        ["diff", "--unified=3", "-M", "--no-ext-diff", snapA, snapB],
        { allowFailure: true },
      );
      const sections = splitUnifiedDiff(patchOut.stdout);
      for (const summary of summaries.values()) {
        const paths = summary.status === "renamed" && summary.oldPath
          ? [summary.oldPath, summary.path]
          : [summary.path];
        let text = paths.map((p) => sections.get(p)).filter((part): part is string => Boolean(part)).join("");
        if (!text) {
          const single = await runGit(
            workspaceDir,
            ["diff", "--unified=3", snapA, snapB, "--", ...paths],
            { allowFailure: true },
          );
          text = single.stdout.toString("utf8");
        }
        const buf = Buffer.from(text, "utf8");
        if (buf.length > PATCH_LIMIT_BYTES) {
          summary.patch = buf.subarray(0, PATCH_LIMIT_BYTES).toString("utf8");
          summary.truncated = true;
        } else {
          summary.patch = text;
        }
      }
    }

    return [...summaries.values()]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map(({ oldPath: _oldPath, ...rest }) => rest);
  }

  // ── GC ──────────────────────────────────────────────────────

  async pruneSnapshots(workspaceDir: string, keepSnapRefs: Set<string>): Promise<{ pruned: number }> {
    const out = await runGitText(workspaceDir, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/calcite/snaps/",
    ]);
    let pruned = 0;
    for (const ref of out.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      if (keepSnapRefs.has(ref)) continue;
      await runGit(workspaceDir, ["update-ref", "-d", ref]);
      pruned++;
    }
    return { pruned };
  }

  // ── Worktree（委托 WorktreeManager，保持端口单实现） ────────

  async acquireWorktree(
    workspaceDir: string,
    req: { runId: string; nodeUid: string; baseSnapRef: string },
  ): Promise<WorktreeHandle> {
    return this.worktrees.acquire(workspaceDir, req);
  }

  async mergeWorktree(workspaceDir: string, handle: WorktreeHandle): Promise<MergeResult> {
    return this.worktrees.merge(workspaceDir, handle);
  }

  async releaseWorktree(workspaceDir: string, handle: WorktreeHandle): Promise<void> {
    return this.worktrees.release(workspaceDir, handle);
  }

  // ── 内部：文件枚举 / 哈希 / 建树 ────────────────────────────

  async listWorktreePaths(workspaceDir: string): Promise<string[]> {
    const out = await runGit(workspaceDir, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ".",
      ":(exclude).calcite",
    ]);
    const paths = out.stdout
      .toString("utf8")
      .split("\0")
      .filter((p) => p.length > 0)
      .map(toPosix)
      .filter((p) => !isProtectedPath(p));
    const seen = new Set<string>();
    const result: string[] = [];
    for (const path of paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      try {
        lstatSync(join(workspaceDir, path));
        result.push(path);
      } catch {
        // 已被删除的 tracked 文件不属于“当前工作区快照”。
      }
    }
    return result.sort();
  }

  async hashPaths(workspaceDir: string, paths: string[]): Promise<Map<string, HashEntry>> {
    const result = new Map<string, HashEntry>();
    const cache = await this.statCacheFor(workspaceDir);
    const regular: string[] = [];
    const symlinks: string[] = [];

    for (const path of paths) {
      if (path.includes("\n") || path.includes("\r")) {
        throw new VcsError("unsupported", `VCS 快照暂不支持含换行的文件名：${JSON.stringify(path)}`);
      }
      const st = lstatSync(join(workspaceDir, path));
      if (st.isSymbolicLink()) {
        symlinks.push(path);
        continue;
      }
      const mode = process.platform !== "win32" && (st.mode & 0o111) !== 0 ? "100755" : "100644";
      const cached = cache.get(path);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.mode === mode) {
        // stat 完全命中：直接复用 blob hash（< 1ms，无需 spawn git）。
        result.set(path, { mode, hash: cached.hash });
        continue;
      }
      regular.push(path);
    }

    if (regular.length > 0) {
      const input = Buffer.from(regular.join("\n") + "\n", "utf8");
      const out = await runGit(workspaceDir, ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
        input,
      }).catch((err) => {
        throw new VcsError("concurrent_modification", `hash-object 失败（文件可能被并发修改）：${(err as Error).message}`);
      });
      const hashes = out.stdout.toString("utf8").split("\n").filter(Boolean);
      if (hashes.length !== regular.length) {
        throw new VcsError(
          "concurrent_modification",
          `hash-object 输出数量不匹配：${hashes.length} != ${regular.length}`,
        );
      }
      for (let i = 0; i < regular.length; i++) {
        const path = regular[i]!;
        const st = statSync(join(workspaceDir, path));
        const mode = process.platform !== "win32" && (st.mode & 0o111) !== 0 ? "100755" : "100644";
        const hash = hashes[i]!;
        cache.set(path, { mtimeMs: st.mtimeMs, size: st.size, mode, hash });
        result.set(path, { mode, hash });
      }
      this.saveStatCache(workspaceDir);
    }

    for (const path of symlinks) {
      const target = readlinkSync(join(workspaceDir, path));
      const out = await runGit(workspaceDir, ["hash-object", "-w", "--no-filters", "--stdin"], {
        input: Buffer.from(target, "utf8"),
      });
      result.set(path, { mode: "120000", hash: out.stdout.toString("utf8").trim() });
    }

    return result;
  }

  // ── stat-hash 缓存（W4-4 / R3） ─────────────────────────

  private statCacheFile(workspaceDir: string): string {
    return join(workspaceDir, ".calcite", "cache", "stat-hash.json");
  }

  private async statCacheFor(workspaceDir: string): Promise<Map<string, StatHashEntry>> {
    let cache = this.statCaches.get(workspaceDir);
    if (cache) return cache;
    cache = this.loadStatCache(workspaceDir);
    this.statCaches.set(workspaceDir, cache);
    // 冷加载后校验缓存 hash 是否仍在对象库中（R3：外部清理/悬空对象立即回退重算）。
    if (!this.statCacheVerified.has(workspaceDir)) {
      this.statCacheVerified.add(workspaceDir);
      await this.verifyStatCache(workspaceDir, cache);
    }
    return cache;
  }

  private loadStatCache(workspaceDir: string): Map<string, StatHashEntry> {
    const file = this.statCacheFile(workspaceDir);
    if (!existsSync(file)) return new Map();
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as StatHashCacheFile;
      if (!raw || typeof raw !== "object" || typeof raw.entries !== "object" || raw.entries === null) {
        return new Map();
      }
      const map = new Map<string, StatHashEntry>();
      for (const [path, entry] of Object.entries(raw.entries)) {
        if (
          entry &&
          typeof entry.mtimeMs === "number" &&
          typeof entry.size === "number" &&
          typeof entry.mode === "string" &&
          typeof entry.hash === "string"
        ) {
          map.set(path, entry);
        }
      }
      return map;
    } catch {
      return new Map();
    }
  }

  private saveStatCache(workspaceDir: string): void {
    const cache = this.statCaches.get(workspaceDir);
    if (!cache) return;
    this.ensureCalciteIgnored(workspaceDir);
    const file = this.statCacheFile(workspaceDir);
    mkdirSync(dirname(file), { recursive: true });
    const payload: StatHashCacheFile = { version: 1, entries: Object.fromEntries(cache) };
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(payload), "utf8");
      renameSync(tmp, file);
    } catch {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }

  /** 写缓存：确保 `.calcite/` 被仓库本地排除（不污染用户 .gitignore / index）。 */
  private ensureCalciteIgnored(workspaceDir: string): void {
    const exclude = join(workspaceDir, ".git", "info", "exclude");
    try {
      mkdirSync(dirname(exclude), { recursive: true });
      const existing = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
      if (existing.split("\n").some((line) => {
        const t = line.trim();
        return t === ".calcite/" || t === ".calcite";
      })) {
        return;
      }
      const prefix = existing === "" || existing.endsWith("\n") ? "" : "\n";
      writeFileSync(exclude, `${existing}${prefix}.calcite/\n`, "utf8");
    } catch {
      /* best-effort：无法写入时缓存仍可用 */
    }
  }

  private async verifyStatCache(workspaceDir: string, cache: Map<string, StatHashEntry>): Promise<void> {
    if (cache.size === 0) return;
    const hashes = [...new Set([...cache.values()].map((entry) => entry.hash))];
    const out = await runGit(workspaceDir, ["cat-file", "--batch-check"], {
      input: Buffer.from(hashes.join("\n") + "\n", "utf8"),
      allowFailure: true,
    });
    if (out.code !== 0) return; // 无法验证时保留，命中时仍会照常建 tree（极端情况由 git 报错暴露）
    const present = new Set<string>();
    for (const line of out.stdout.toString("utf8").split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2 && parts[1] !== "missing") present.add(parts[0]!);
    }
    for (const [path, entry] of cache) {
      if (!present.has(entry.hash)) cache.delete(path);
    }
  }

  /** 写回后同步 stat-hash 缓存（内容已知，仅刷新 stat 字段）。 */
  private recordStatHash(workspaceDir: string, relPath: string, entry: { mode: string; hash: string }): void {
    const cache = this.statCaches.get(workspaceDir);
    if (!cache) return;
    let mtimeMs = 0;
    let size = 0;
    try {
      const st = lstatSync(join(workspaceDir, relPath));
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      /* ignore */
    }
    cache.set(relPath, { mtimeMs, size, mode: entry.mode, hash: entry.hash });
  }

  private async writeTree(workspaceDir: string, indexInfo: string): Promise<string> {
    const cacheDir = resolve(workspaceDir, ".calcite", "cache");
    mkdirSync(cacheDir, { recursive: true });
    const indexPath = join(cacheDir, `tmp-idx-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexPath };
    try {
      if (existsSync(indexPath)) unlinkSync(indexPath);
      await runGit(workspaceDir, ["update-index", "-z", "--index-info"], {
        input: Buffer.from(indexInfo, "utf8"),
        env,
      });
      const tree = await runGitText(workspaceDir, ["write-tree"], { env });
      return tree.stdout.trim();
    } finally {
      for (const p of [indexPath, `${indexPath}.lock`]) {
        try {
          if (existsSync(p)) unlinkSync(p);
        } catch {
          /* 临时索引清理失败不影响快照正确性；下次用新 uuid */
        }
      }
    }
  }

  // ── 内部：树读取 / blob 读取 / 精确写回 ─────────────────────

  async readTreeEntries(workspaceDir: string, snapRef: string): Promise<TreeEntry[]> {
    const out = await runGit(workspaceDir, ["ls-tree", "-r", "-z", snapRef]);
    const tokens = out.stdout.toString("utf8").split("\0").filter(Boolean);
    const entries: TreeEntry[] = [];
    for (const token of tokens) {
      const tab = token.indexOf("\t");
      if (tab < 0) throw new VcsError("corrupt_snapshot", `ls-tree 行格式非法：${token.slice(0, 80)}`);
      const meta = token.slice(0, tab).split(" ");
      if (meta.length !== 3) throw new VcsError("corrupt_snapshot", `ls-tree 元数据非法：${token.slice(0, 80)}`);
      const [mode, type, hash] = meta as [string, string, string];
      if (type !== "blob") {
        throw new VcsError("unsupported", `快照包含非 blob 条目（${type} / mode ${mode}）：${token.slice(tab + 1)}`);
      }
      const path = token.slice(tab + 1);
      assertSafeRelativePath(path, "快照路径");
      entries.push({ mode, hash, path });
    }
    return entries;
  }

  async readBlobs(workspaceDir: string, hashes: string[]): Promise<Map<string, Buffer>> {
    const map = new Map<string, Buffer>();
    if (hashes.length === 0) return map;
    const out = await runGit(workspaceDir, ["cat-file", "--batch"], {
      input: Buffer.from(hashes.join("\n") + "\n", "utf8"),
    });
    const buf = out.stdout;
    let pos = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl < 0) break;
      const header = buf.subarray(pos, nl).toString("utf8");
      pos = nl + 1;
      const parts = header.split(" ");
      if (parts.length < 3 || parts[1] === "missing") {
        throw new VcsError("corrupt_snapshot", `cat-file 无法读取对象：${header}`);
      }
      const hash = parts[0]!;
      const size = Number(parts[2]);
      if (!Number.isInteger(size) || size < 0 || pos + size > buf.length) {
        throw new VcsError("corrupt_snapshot", `cat-file 对象大小非法：${header}`);
      }
      map.set(hash, buf.subarray(pos, pos + size));
      pos += size + 1; // 跳过对象后的换行
    }
    return map;
  }

  private ensureAncestorsAreDirs(workspaceDir: string, relPath: string): void {
    const parts = relPath.split("/");
    let current = workspaceDir;
    for (let i = 0; i < parts.length - 1; i++) {
      current = join(current, parts[i]!);
      const st = this.lstatSafe(current);
      if (!st) {
        mkdirSync(current);
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) {
        this.removeAbs(current, parts.slice(0, i + 1).join("/"));
        mkdirSync(current);
      }
    }
  }

  private async writeBlobExact(
    workspaceDir: string,
    relPath: string,
    mode: string,
    bytes: Buffer,
  ): Promise<void> {
    const safe = assertSafeRelativePath(relPath, "快照路径");
    const abs = resolveWithin(workspaceDir, safe);
    mkdirSync(dirname(abs), { recursive: true });

    if (existsSync(abs) || this.lstatSafe(abs)) {
      const st = this.lstatSafe(abs);
      if (st?.isDirectory() && !st.isSymbolicLink()) {
        await withRetry(() => {
          rmSync(abs, { recursive: true, force: true });
        });
      } else {
        await withRetry(() => {
          try {
            chmodSync(abs, 0o666);
          } catch {
            /* Windows / 只读文件 */
          }
          unlinkSync(abs);
        });
      }
    }

    if (mode === "120000") {
      const target = bytes.toString("utf8");
      try {
        symlinkSync(target, abs, "file");
      } catch (err) {
        throw new VcsError(
          "unsupported",
          `还原符号链接失败（Windows 需开启开发者模式/管理员权限）：${relPath}`,
          (err as Error).message,
        );
      }
      return;
    }

    const tmp = join(dirname(abs), `.calcite-restore-${process.pid}-${randomUUID()}.tmp`);
    writeFileSync(tmp, bytes);
    try {
      await withRetry(() => renameSync(tmp, abs));
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore */
      }
      throw err;
    }
    if (process.platform !== "win32" && mode === "100755") {
      try {
        chmodSync(abs, 0o755);
      } catch {
        /* best effort */
      }
    }
  }

  private async removeWorktreePath(workspaceDir: string, relPath: string): Promise<void> {
    if (isProtectedPath(relPath)) {
      throw new VcsError("unsafe_path", `拒绝删除受保护路径：${relPath}`);
    }
    const safe = assertSafeRelativePath(relPath, "清理路径");
    const abs = resolveWithin(workspaceDir, safe);
    if (!this.lstatSafe(abs)) return;
    this.removeAbs(abs, safe);
    // 清掉因此变空的父目录（不越过 workspace，不动受保护目录）。
    let parent = dirname(abs);
    const root = resolve(workspaceDir);
    while (parent !== root && isSubPath(root, parent)) {
      try {
        if (readdirSync(parent).length > 0) break;
        rmSync(parent, { recursive: false });
      } catch {
        break;
      }
      parent = dirname(parent);
    }
  }

  private removeAbs(abs: string, display: string): void {
    if (isProtectedPath(display)) {
      throw new VcsError("unsafe_path", `拒绝删除受保护路径：${display}`);
    }
    const st = this.lstatSafe(abs);
    if (!st) return;
    if (st.isDirectory() && !st.isSymbolicLink()) {
      rmSync(abs, { recursive: true, force: true });
    } else {
      try {
        chmodSync(abs, 0o666);
      } catch {
        /* ignore */
      }
      unlinkSync(abs);
    }
  }

  private lstatSafe(path: string): ReturnType<typeof lstatSync> | undefined {
    try {
      return lstatSync(path);
    } catch {
      return undefined;
    }
  }
}

// ── diff -z 解析 ──────────────────────────────────────────────

interface NameStatusInfo {
  status: FileDiffSummary["status"];
  oldPath?: string;
}

function normalizeStatus(raw: string): FileDiffSummary["status"] | undefined {
  const c = raw[0];
  if (c === "A") return "added";
  if (c === "M" || c === "T") return "modified";
  if (c === "D") return "deleted";
  if (c === "R") return "renamed";
  if (c === "C") return "added";
  return undefined;
}

function parseNameStatusZ(buf: Buffer): Map<string, NameStatusInfo> {
  const tokens = buf.toString("utf8").split("\0");
  const out = new Map<string, NameStatusInfo>();
  let i = 0;
  while (i < tokens.length) {
    const statusRaw = tokens[i++];
    if (!statusRaw) continue;
    const status = normalizeStatus(statusRaw);
    if (!status) continue;
    if (status === "renamed") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (!oldPath || !newPath) break;
      out.set(newPath, { status, oldPath });
    } else {
      const path = tokens[i++];
      if (!path) break;
      out.set(path, { status });
    }
  }
  return out;
}

function parseNumstatZ(buf: Buffer): Map<string, { additions: number; deletions: number }> {
  const tokens = buf.toString("utf8").split("\0");
  const out = new Map<string, { additions: number; deletions: number }>();
  let i = 0;
  while (i < tokens.length) {
    const record = tokens[i++];
    if (!record) continue;
    const parts = record.split("\t");
    if (parts.length < 3) continue;
    const add = parts[0] === "-" ? 0 : Number(parts[0]);
    const del = parts[1] === "-" ? 0 : Number(parts[1]);
    let path = parts[2] ?? "";
    if (path === "") {
      // rename：第三个字段为空，随后 oldPath、newPath 两个 NUL token。
      i++; // oldPath
      path = tokens[i++] ?? "";
    }
    if (!path) continue;
    out.set(path, {
      additions: Number.isFinite(add) ? add : 0,
      deletions: Number.isFinite(del) ? del : 0,
    });
  }
  return out;
}

/**
 * 将单次 `git diff` 输出按 `diff --git ` 边界切分，映射到对应路径。
 * 同时登记 rename 的 oldPath 与 newPath，便于按任一路径回填 patch。
 */
function splitUnifiedDiff(buf: Buffer): Map<string, string> {
  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const sections = new Map<string, string>();
  let current: string[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    const sectionText = current.join("\n");
    let oldPath = "";
    let newPath = "";
    for (const line of current) {
      if (oldPath === "" && line.startsWith("--- a/")) oldPath = line.slice(6);
      if (newPath === "" && line.startsWith("+++ b/")) newPath = line.slice(6);
    }
    if (newPath) sections.set(newPath, sectionText);
    if (oldPath) sections.set(oldPath, sectionText);
    current = [];
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) flush();
    current.push(line);
  }
  flush();
  return sections;
}
