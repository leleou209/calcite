/**
 * @calcite/vcs —— 工作区副作用控制（Git 私有 Ref 快照 / Worktree 隔离 / 非 Git 降级）。
 *
 * 工厂 `createWorkspaceVcs(workspaceDir)`：
 * - 工作区是 Git 仓库根（toplevel）→ `GitShadowVcs`（真字节级快照 + Worktree 并发隔离）；
 * - 否则 → `CopyFallbackVcs`（内容寻址 blob 池；`supportsParallelWriteIsolation=false`，
 *   运行时必须把同批 readwrite 节点降级为串行）。
 */
import type { WorkspaceVcsPort } from "@calcite/contract";
import { GitShadowVcs, type GitShadowVcsOptions } from "./git-shadow.ts";
import { CopyFallbackVcs } from "./copy-fallback.ts";
import { isGitWorktreeRoot } from "./git-exec.ts";

export { GitShadowVcs, type GitShadowVcsOptions } from "./git-shadow.ts";
export { CopyFallbackVcs } from "./copy-fallback.ts";
export { WorktreeManager, type GitShadowInternals, type WorktreeOptions } from "./worktree.ts";
export {
  VcsError,
  type VcsErrorCode,
  assertSafeFileComponent,
  assertSafeRefComponent,
  assertSafeRelativePath,
  assertSafeSnapRef,
  isGitWorktreeRoot,
  isProtectedPath,
  runGit,
  runGitText,
  SHADOW_GIT_CONFIG,
  withRetry,
} from "./git-exec.ts";

/** 按工作区实际类型选择 VCS 实现。 */
export async function createWorkspaceVcs(
  workspaceDir: string,
  opts: GitShadowVcsOptions = {},
): Promise<WorkspaceVcsPort> {
  if (await isGitWorktreeRoot(workspaceDir)) return new GitShadowVcs(opts);
  return new CopyFallbackVcs();
}
