/**
 * @calcite/vcs —— WorktreeManager：并行写节点的隔离与无损合并。
 *
 * 红队审计吸收点：
 * - P1-14：目录名用短 hash，避免 `.calcite/worktrees/<runId>-<nodeUid>` 叠加长仓库路径突破 260。
 * - P1-17：`merge-tree` 退出码必须区分 0（成功）/ 1（冲突）/ 其它（git 错误，fail-loud）。
 * - P1-18：快照检出不含 ignored 依赖；默认把主工作区 `node_modules` 以 junction/符号链接挂入，
 *   并复制 `.env*`，否则节点里的 `npm test`/`pytest` 根本跑不起来。
 * - P1-19：Windows `worktree remove --force` 遇 EBUSY/EPERM 短退避重试，最后 `worktree prune`。
 */
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { MergeResult, WorktreeHandle } from "@calcite/contract";
import {
  assertSafeRefComponent,
  assertSafeSnapRef,
  runGit,
  runGitText,
  VcsError,
  withRetry,
} from "./git-exec.ts";

export interface GitShadowInternals {
  captureTree(workspaceDir: string): Promise<string>;
  createCommit(workspaceDir: string, tree: string, message: string): Promise<string>;
  createSnapshotRef(
    workspaceDir: string,
    runId: string,
    nodeUid: string,
    phase: string,
    commit: string,
  ): Promise<string>;
  restoreSnapshot(
    workspaceDir: string,
    snapRef: string,
    opts?: { mode?: "hard" | "backup_dirty_first" },
  ): Promise<{ backupSnapRef?: string }>;
  listWorktreePaths(workspaceDir: string): Promise<string[]>;
}

export interface WorktreeOptions {
  /**
   * ignored 依赖挂入策略：
   * - "junction"：`node_modules` 建 junction/符号链接（默认；不改内容、最省磁盘）；
   * - "copy"：递归复制 `node_modules`（兼容不支持 junction 的环境，代价高）；
   * - "off"：不挂入（调用方自行保证节点不依赖 ignored 文件）。
   */
  linkIgnored?: "junction" | "copy" | "off";
  /** 额外需要挂入/复制的工作区相对路径（目录 junction，文件复制）。 */
  ignoredPaths?: string[];
}

interface WorktreeInfo {
  runId: string;
  nodeUid: string;
  baseSnapRef: string;
  dir: string;
}

export class WorktreeManager {
  private readonly vcs: GitShadowInternals;
  private readonly opts: WorktreeOptions;
  private readonly infos = new Map<string, WorktreeInfo>();

  constructor(vcs: GitShadowInternals, opts: WorktreeOptions = {}) {
    this.vcs = vcs;
    this.opts = opts;
  }

  async acquire(
    workspaceDir: string,
    req: { runId: string; nodeUid: string; baseSnapRef: string },
  ): Promise<WorktreeHandle> {
    assertSafeRefComponent(req.runId, "runId");
    assertSafeRefComponent(req.nodeUid, "nodeUid");
    assertSafeSnapRef(req.baseSnapRef);

    const verify = await runGitText(workspaceDir, ["rev-parse", "--verify", `${req.baseSnapRef}^{tree}`], {
      allowFailure: true,
    });
    if (verify.code !== 0) {
      throw new VcsError("snapshot_not_found", `Worktree 基线快照不存在：${req.baseSnapRef}`);
    }

    const short = createHash("sha256").update(`${req.runId}\0${req.nodeUid}`).digest("hex").slice(0, 12);
    const id = `wt-${short}`;
    const dir = join(workspaceDir, ".calcite", "worktrees", id);
    mkdirSync(join(workspaceDir, ".calcite", "worktrees"), { recursive: true });

    if (existsSync(dir)) {
      // 上一次崩溃遗留：先尝试让 git 注销，再物理删除。
      await runGit(workspaceDir, ["worktree", "remove", "--force", dir], { allowFailure: true });
      if (existsSync(dir)) await withRetry(() => rmSync(dir, { recursive: true, force: true }));
      await runGit(workspaceDir, ["worktree", "prune"], { allowFailure: true });
    }

    const added = await runGit(
      workspaceDir,
      ["worktree", "add", "--detach", dir, req.baseSnapRef],
      { allowFailure: true },
    );
    if (added.code !== 0) {
      throw new VcsError(
        "git_failed",
        `git worktree add 失败（exit ${added.code}）：${added.stderr.toString("utf8").trim()}`,
      );
    }

    try {
      this.linkIgnored(workspaceDir, dir);
    } catch (err) {
      await runGit(workspaceDir, ["worktree", "remove", "--force", dir], { allowFailure: true });
      throw err instanceof VcsError
        ? err
        : new VcsError("git_failed", `Worktree ignored 依赖挂入失败：${(err as Error).message}`);
    }

    this.infos.set(id, {
      runId: req.runId,
      nodeUid: req.nodeUid,
      baseSnapRef: req.baseSnapRef,
      dir,
    });

    return {
      id,
      nodeUid: req.nodeUid,
      dir,
      branchName: "detached",
      baseSnapRef: req.baseSnapRef,
    };
  }

  async merge(workspaceDir: string, handle: WorktreeHandle): Promise<MergeResult> {
    const info = this.infos.get(handle.id);
    if (!info) {
      throw new VcsError("unsupported", `未知 Worktree 句柄：${handle.id}`);
    }
    if (!existsSync(handle.dir)) {
      throw new VcsError("worktree_busy", `Worktree 目录不存在（可能已被释放）：${handle.dir}`);
    }

    const nodeTree = await this.vcs.captureTree(handle.dir);
    const mainTree = await this.vcs.captureTree(workspaceDir);

    const merged = await runGit(
      workspaceDir,
      [
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        `--merge-base=${info.baseSnapRef}`,
        mainTree,
        nodeTree,
      ],
      { allowFailure: true },
    );

    const stdout = merged.stdout.toString("utf8");
    const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
    const treeHash = lines[0]?.trim() ?? "";

    if (merged.code === 0) {
      if (!/^[0-9a-f]{40,64}$/.test(treeHash)) {
        throw new VcsError("git_failed", `merge-tree 成功但未返回 tree：${stdout.slice(0, 200)}`);
      }
      // 保护主工作区：先记录合并前 tree，restore 失败时回滚。
      const beforeCommit = await this.vcs.createCommit(workspaceDir, mainTree, `calcite-premerge ${handle.id}`);
      const beforeRef = await this.vcs.createSnapshotRef(
        workspaceDir,
        info.runId,
        `${handle.id}-premerge`,
        "before",
        beforeCommit,
      );

      const commit = await this.vcs.createCommit(workspaceDir, treeHash, `calcite-merge ${handle.id}`);
      const mergedSnapRef = await this.vcs.createSnapshotRef(
        workspaceDir,
        info.runId,
        `${handle.id}-merge`,
        "after",
        commit,
      );
      try {
        await this.vcs.restoreSnapshot(workspaceDir, mergedSnapRef, { mode: "hard" });
      } catch (err) {
        await this.vcs.restoreSnapshot(workspaceDir, beforeRef, { mode: "hard" }).catch(() => undefined);
        throw err;
      }
      return { ok: true, mergedSnapRef };
    }

    if (merged.code === 1) {
      const conflicts = lines.slice(1).filter((l) => !l.startsWith("Auto-merging") && !l.startsWith("CONFLICT"));
      if (conflicts.length === 0) {
        // 某些 Git 版本把路径只写在 stderr 的 CONFLICT 行里。
        const stderr = merged.stderr.toString("utf8");
        for (const m of stderr.matchAll(/CONFLICT \([^)]*\): (?:Merge conflict in|.*?)\s*(.+)$/gm)) {
          const p = m[1]?.trim();
          if (p) conflicts.push(p);
        }
      }
      return { ok: false, conflicts: [...new Set(conflicts)].sort() };
    }

    throw new VcsError(
      "git_failed",
      `git merge-tree 失败（exit ${merged.code}）：${merged.stderr.toString("utf8").trim() || stdout.trim()}`,
      { code: merged.code },
    );
  }

  async release(workspaceDir: string, handle: WorktreeHandle): Promise<void> {
    this.infos.delete(handle.id);
    if (!existsSync(handle.dir)) {
      await runGit(workspaceDir, ["worktree", "prune"], { allowFailure: true });
      return;
    }

    const attempts = 10;
    let last = "";
    for (let i = 0; i < attempts; i++) {
      const r = await runGit(workspaceDir, ["worktree", "remove", "--force", handle.dir], {
        allowFailure: true,
      });
      if (r.code === 0 && !existsSync(handle.dir)) {
        await runGit(workspaceDir, ["worktree", "prune"], { allowFailure: true });
        return;
      }
      last = r.stderr.toString("utf8").trim();
      if (existsSync(handle.dir)) {
        await new Promise((resolve) => setTimeout(resolve, 60 * (i + 1)));
      }
    }

    // git 已经注销但目录残留：物理清掉（句柄释放后）。
    if (existsSync(handle.dir)) {
      try {
        await withRetry(() => rmSync(handle.dir, { recursive: true, force: true }), { attempts: 6, baseMs: 60 });
      } catch (err) {
        throw new VcsError(
          "worktree_busy",
          `Worktree 释放失败（Windows 句柄未释放）：${handle.dir}；${last || (err as Error).message}`,
        );
      }
    }
    await runGit(workspaceDir, ["worktree", "prune"], { allowFailure: true });
  }

  /** 把主工作区的 ignored 依赖挂入 worktree：目录 junction/符号链接，`.env*` 复制。 */
  private linkIgnored(workspaceDir: string, worktreeDir: string): void {
    const mode = this.opts.linkIgnored ?? "junction";
    if (mode === "off") return;

    const candidates = new Set<string>(["node_modules"]);
    for (const p of this.opts.ignoredPaths ?? []) candidates.add(p.replace(/\\/g, "/"));

    for (const rel of candidates) {
      if (!rel || rel.includes("..") || rel.startsWith("/")) continue;
      const src = join(workspaceDir, rel);
      const dst = join(worktreeDir, rel);
      if (!existsSync(src) || existsSync(dst)) continue;
      const st = lstatSync(src);
      mkdirLocked(dst);
      try {
        if (st.isDirectory()) {
          if (mode === "copy") {
            cpSync(src, dst, { recursive: true, verbatimSymlinks: true });
          } else {
            symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
          }
        } else {
          copyFileSync(src, dst);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        throw new VcsError(
          "unsupported",
          `无法把 ignored 路径挂入 Worktree：${rel}（${mode}，${code ?? "unknown"}）。` +
            `Windows 可开启开发者模式，或把 worktree.linkIgnored 设为 "copy"/"off"。`,
          (err as Error).message,
        );
      }
    }

    // `.env*` 是 secrets，通常不应 junction；复制一份到隔离目录，避免节点读不到配置。
    for (const name of readdirSync(workspaceDir)) {
      if (!/^\.env(\..*)?$/.test(name)) continue;
      const src = join(workspaceDir, name);
      const dst = join(worktreeDir, name);
      if (existsSync(dst)) continue;
      try {
        const st = lstatSync(src);
        if (st.isFile()) copyFileSync(src, dst);
      } catch {
        /* .env 只是 best-effort 便利；读不到时节点会 fail-loud */
      }
    }
  }
}

function mkdirLocked(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    /* parent 已存在 */
  }
}
