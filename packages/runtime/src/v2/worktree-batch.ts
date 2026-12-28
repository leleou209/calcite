/**
 * @calcite/runtime v2 —— 并行写节点 Worktree 批量获取、失败全回滚降串行与运行前后快照捕获。
 */
import { redactErrorSecrets, type WorktreeHandle } from "@calcite/contract";
import { SnapshotCaptureError, snapshotFailureDetails, type NodeRT, type RuntimeV2Host } from "./types.ts";

export async function executeBatch(host: RuntimeV2Host, batch: NodeRT[]): Promise<void> {
  const worktreeNodes = batch.filter(
    (rt) =>
      rt.plan.config.toolMode === "readwrite" &&
      rt.plan.config.workspaceIsolation === "worktree",
  );

  if (worktreeNodes.length >= 2 && host.deps.vcs) {
    if (host.deps.vcs.kind === "copy_fallback") {
      host.emit("vcs_fallback_serial_writes", undefined, undefined, {
        nodes: worktreeNodes.map((rt) => rt.plan.uid),
      });
      for (const rt of batch) await host.guardedExecute(rt);
      return;
    }
    const acquired: Array<{ rt: NodeRT; handle: WorktreeHandle }> = [];
    try {
      const baseSnapRef = await host.deps.vcs.captureSnapshot(host.archive.workspaceDir, {
        runId: host.runId,
        nodeUid: "__batch_base__",
        phase: "before",
      });
      for (const rt of worktreeNodes) {
        const handle = await host.deps.vcs.acquireWorktree(host.archive.workspaceDir, {
          runId: host.runId,
          nodeUid: rt.plan.uid,
          baseSnapRef,
        });
        rt.worktree = handle;
        acquired.push({ rt, handle });
      }
    } catch (err) {
      // W21-8：中途任一 worktree 获取失败时回滚已获取的全部 worktree，并降级为串行执行，
      // 严禁出现「部分在 worktree、部分在主工作区」并行踩踏。
      for (const { rt, handle } of acquired) {
        rt.worktree = undefined;
        try {
          await host.deps.vcs.releaseWorktree(host.archive.workspaceDir, handle);
        } catch {
          /* 释放失败不掩盖回退 */
        }
      }
      host.emit("vcs_worktree_unavailable", undefined, undefined, {
        error: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
        fallback: "serial",
      });
      for (const rt of batch) await host.guardedExecute(rt);
      return;
    }
  }

  await Promise.all(batch.map((rt) => host.guardedExecute(rt)));
}

export async function captureNodeSnapshot(
host: RuntimeV2Host,
rt: NodeRT,
  phase: "before" | "after",
  cwd: string,
): Promise<string> {
  const vcs = host.deps.vcs;
  if (!vcs) throw new Error("内部错误：未注入 WorkspaceVcsPort");
  try {
    return await vcs.captureSnapshot(cwd, {
      runId: host.runId,
      nodeUid: rt.plan.uid,
      phase,
    });
  } catch (err) {
    const details = snapshotFailureDetails(cwd, err);
    throw new SnapshotCaptureError(
      phase,
      details.relPath,
      details.fsCode,
      err instanceof Error ? err.message : String(err),
    );
  }
}
