/**
 * @calcite/daemon · GovernanceWorktreePool
 *
 * 为治理受管步骤提供隔离 Git Worktree 池、堆叠集成基线与一键整单合入：
 * - 复用 `@calcite/vcs` 的真实 `GitShadowVcs` / `WorktreeManager`（3-way merge-tree 无损合入、
 *   Windows 退避释放与 prune、`.calcite` 保护）；
 * - 支持 `upstreamRunIds` / `orderIds` 堆叠集成基线，下游步骤无需提前合入即可看到已完成上游改动；
 * - 支持 `collectOrderDiffSummary`（异步真实 diff + 冲突预检）、`getCachedOrderDiffSummary`（同步视图）
 *   与 `landOrder`（原子一键整单合入）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GitShadowVcs, runGit, runGitText, type WorktreeOptions } from "@calcite/vcs";
import {
  buildCachedOrderDiffSummary,
  buildIntegratedBaseSnapshot,
  computeTreeDiffSummary,
  foldLeasesOntoBaseTree,
  formatDiffStatLine,
  resolveUpstreamLeaseRecords,
  restoreMergedTreeSafely,
  topologicalSortLeases,
  WorktreeIntegrationConflictError,
  type ActiveLeaseRecord,
  type OrderLeaseDiffBreakdown,
  type OrderWorktreeDiffSummary,
  type OrderWorktreeLandResult,
  type WorktreeAllocateKey,
  type WorktreeConflictPreview,
  type WorktreeDiffSummary,
  type WorktreeLandResult,
  type WorktreeLease,
} from "./worktree-integration.ts";
import {
  buildWorktreeDiffReport,
  checkLeasesOwnedPaths,
  cloneLease,
  collectWorktreePathDiffSummary,
  commitMergedTreeToBranch,
  discoverActiveGovernanceOrderIds,
  isGitWorktreeEligible,
  leaseToDetachedHandle,
  readPersistedLeaseRegistry,
  safeRefPart,
  writePersistedLeaseRegistry,
  type LeaseUnifiedDiffEntry,
  type OwnedPathsViolationRecord,
  type WorktreeDiffReport,
  type WorktreeFileUnifiedDiff,
  type WorktreeLandMode,
  type WorktreeLandOptions,
} from "./worktree-diff-and-branch.ts";

export {
  isGitWorktreeEligible,
  WorktreeIntegrationConflictError,
  type LeaseUnifiedDiffEntry,
  type OrderLeaseDiffBreakdown,
  type OrderWorktreeDiffSummary,
  type OrderWorktreeLandResult,
  type OwnedPathsViolationRecord,
  type WorktreeAllocateKey,
  type WorktreeConflictPreview,
  type WorktreeDiffReport,
  type WorktreeDiffSummary,
  type WorktreeFileUnifiedDiff,
  type WorktreeLandMode,
  type WorktreeLandOptions,
  type WorktreeLandResult,
  type WorktreeLease,
};

export interface GovernanceWorktreePoolOptions {
  workspaceDir: string;
  vcs?: GitShadowVcs;
  worktreeOptions?: WorktreeOptions;
  /** 是否持久化 `.calcite/governance/worktrees.json` 以支持崩溃清理（默认 true）。 */
  persistRegistry?: boolean;
  now?: () => number;
}

export class GovernanceWorktreePool {
  readonly workspaceDir: string;
  private readonly vcs: GitShadowVcs;
  private readonly persistRegistry: boolean;
  private readonly now: () => number;
  private readonly leases = new Map<string, ActiveLeaseRecord>();
  private readonly landedRunIds = new Set<string>();
  private readonly supersededTreeByRunId = new Map<string, string>();
  private readonly conflictPreviewCache = new Map<string, WorktreeConflictPreview[]>();
  /** 仅串行化极短的 git worktree 创建/清理元操作，绝不串行化步骤并发执行。 */
  private gitOpChain: Promise<void> = Promise.resolve();

  constructor(workspaceOrOpts: string | GovernanceWorktreePoolOptions) {
    const opts = typeof workspaceOrOpts === "string" ? { workspaceDir: workspaceOrOpts } : workspaceOrOpts;
    this.workspaceDir = opts.workspaceDir;
    this.vcs = opts.vcs ?? new GitShadowVcs(opts.worktreeOptions ? { worktree: opts.worktreeOptions } : {});
    this.persistRegistry = opts.persistRegistry ?? true;
    this.now = opts.now ?? (() => Date.now());
  }

  private registryPath(): string {
    return join(this.workspaceDir, ".calcite", "governance", "worktrees.json");
  }

  private async runSerializedGitOp<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.gitOpChain;
    let release!: () => void;
    this.gitOpChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private readPersistedRegistry(): Record<string, WorktreeLease> {
    return readPersistedLeaseRegistry(this.registryPath());
  }

  private persistLeasesMap(leasesMap: Record<string, WorktreeLease>): void {
    if (!this.persistRegistry) return;
    writePersistedLeaseRegistry(this.registryPath(), leasesMap);
  }

  private writePersistedRegistry(): void {
    this.persistLeasesMap(Object.fromEntries([...this.leases.entries()].map(([id, rec]) => [id, rec.lease])));
  }

  private orderedRecordsForOrders(orderIds: readonly string[]): ActiveLeaseRecord[] {
    const targetSet = new Set(orderIds.map((id) => id.trim()).filter(Boolean));
    if (targetSet.size === 0) return [];
    return topologicalSortLeases([...this.leases.values()].filter((rec) => targetSet.has(rec.lease.orderId)));
  }

  private leaseSignature(records: readonly ActiveLeaseRecord[]): string {
    return records.map((r) => r.lease.runId).join("|");
  }

  isEligible(workspaceDir: string = this.workspaceDir): boolean {
    return isGitWorktreeEligible(workspaceDir);
  }

  getLease(runId: string): WorktreeLease | undefined {
    const rec = this.leases.get(runId);
    return rec ? cloneLease(rec.lease) : undefined;
  }

  listLeases(orderId?: string): WorktreeLease[] {
    const all = [...this.leases.values()].map((rec) => cloneLease(rec.lease));
    return orderId === undefined ? all : all.filter((lease) => lease.orderId === orderId);
  }

  /** 按拓扑与创建顺序返回指定一组订单的全部活跃未合入 worktree 租约。 */
  listLeasesForOrders(orderIds: readonly string[]): WorktreeLease[] {
    return this.orderedRecordsForOrders(orderIds).map((rec) => cloneLease(rec.lease));
  }

  /**
   * 为受管步骤分配独立 detached worktree；不合格工作区返回 null。
   * 当提供 `upstreamRunIds`（或未提供 `upstreamRunIds` 时提供 `orderIds`）且指向活跃未合入租约时，
   * 在对象库中 3-way 合成集成基线并检出，绝不修改主工作区；冲突时抛 `WorktreeIntegrationConflictError`。
   */
  async allocate(key: WorktreeAllocateKey): Promise<WorktreeLease | null> {
    if (!this.isEligible(this.workspaceDir)) return null;
    const existing = this.leases.get(key.runId);
    if (existing && existsSync(existing.lease.worktreePath)) return cloneLease(existing.lease);

    return this.runSerializedGitOp(async () => {
      const recheck = this.leases.get(key.runId);
      if (recheck && existsSync(recheck.lease.worktreePath)) return cloneLease(recheck.lease);
      const headRes = await runGitText(this.workspaceDir, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
      const baseHead = headRes.stdout.trim();
      if (headRes.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseHead)) return null;

      const safeRun = safeRefPart(key.runId, "run");
      const safeNode = safeRefPart(`${key.orderId}_${key.stepId}_a${key.attempt}`, "step");
      const upstreamRecords = resolveUpstreamLeaseRecords(this.leases, key);

      let baseSnapRef: string;
      let rootBaseSnapRef: string;
      let upstreamRunIds: string[] | undefined;
      let upstreamTreeHashes: Record<string, string> | undefined;

      if (upstreamRecords.length > 0) {
        const integrated = await buildIntegratedBaseSnapshot({
          workspaceDir: this.workspaceDir,
          vcs: this.vcs,
          key,
          safeRun,
          safeNode,
          upstreamRecords,
          allActiveLeases: this.leases,
          alreadyLandedRunIds: this.landedRunIds,
          supersededTreeByRunId: this.supersededTreeByRunId,
        });
        baseSnapRef = integrated.baseSnapRef;
        rootBaseSnapRef = integrated.rootBaseSnapRef;
        upstreamRunIds = integrated.upstreamRunIds;
        upstreamTreeHashes = integrated.upstreamTreeHashes;
      } else {
        baseSnapRef = await this.vcs.captureSnapshot(this.workspaceDir, { runId: safeRun, nodeUid: safeNode, phase: "before" });
        rootBaseSnapRef = baseSnapRef;
      }

      const handle = await this.vcs.acquireWorktree(this.workspaceDir, { runId: safeRun, nodeUid: safeNode, baseSnapRef });
      const lease: WorktreeLease = {
        runId: key.runId,
        orderId: key.orderId,
        stepId: key.stepId,
        attempt: key.attempt,
        worktreePath: handle.dir,
        baseHead,
        createdAt: this.now(),
        worktreeId: handle.id,
        baseSnapRef,
        rootBaseSnapRef,
        ...(upstreamRunIds && upstreamRunIds.length > 0 ? { upstreamRunIds } : {}),
        ...(key.ownedPaths && key.ownedPaths.length > 0 ? { ownedPaths: [...key.ownedPaths] } : {}),
      };
      this.leases.set(key.runId, { lease, handle, ...(upstreamTreeHashes ? { upstreamTreeHashes } : {}) });
      this.conflictPreviewCache.clear();
      this.writePersistedRegistry();
      return cloneLease(lease);
    });
  }

  /** GV-1：标记该隔离工作树步骤已完成，使重启后可安全再水化待合入改动。 */
  markCompleted(runId: string): boolean {
    const rec = this.leases.get(runId);
    if (!rec) return false;
    rec.lease.completed = true;
    this.writePersistedRegistry();
    return true;
  }

  /** GV-1：采集单租约或整单的逐文件统一 Diff 补丁、实时 3-way 冲突矩阵与 ownedPaths 越界清单。 */
  async collectWorktreeDiff(input: {
    runId?: string;
    orderIds?: readonly string[];
    maxPatchBytes?: number;
  }): Promise<WorktreeDiffReport> {
    if (input.runId !== undefined) {
      const rec = this.leases.get(input.runId);
      if (!rec) {
        throw new Error(`找不到工作树租约：${input.runId}`);
      }
      const summary = await this.collectOrderDiffSummary([rec.lease.orderId]);
      const leaseFiles = new Set(rec.lease.filesChanged ?? []);
      const filteredConflicts = summary.conflicts.filter(
        (c) => c.runId === input.runId || c.conflicts.some((f) => leaseFiles.has(f)),
      );
      const filteredSummary: OrderWorktreeDiffSummary = {
        ...summary,
        leases: summary.leases.filter((l) => l.runId === input.runId),
        conflicts: filteredConflicts,
        canLandCleanly: filteredConflicts.length === 0,
      };
      return buildWorktreeDiffReport({
        workspaceDir: this.workspaceDir,
        vcs: this.vcs,
        records: [rec],
        summary: filteredSummary,
        ...(input.maxPatchBytes !== undefined ? { maxPatchBytes: input.maxPatchBytes } : {}),
      });
    }
    const orderIds = input.orderIds ?? [...new Set([...this.leases.values()].map((r) => r.lease.orderId))];
    const ordered = this.orderedRecordsForOrders(orderIds);
    const summary = await this.collectOrderDiffSummary(orderIds);
    return buildWorktreeDiffReport({
      workspaceDir: this.workspaceDir,
      vcs: this.vcs,
      records: ordered,
      summary,
      ...(input.maxPatchBytes !== undefined ? { maxPatchBytes: input.maxPatchBytes } : {}),
    });
  }

  /** 采集指定隔离 worktree 的真实变更摘要（含已跟踪修改与新建未跟踪文件）。 */
  async collectDiffSummary(runId: string): Promise<WorktreeDiffSummary | null> {
    const rec = this.leases.get(runId);
    if (!rec) return null;
    const res = await collectWorktreePathDiffSummary(rec.lease.worktreePath);
    if (!res) return null;
    rec.lease.filesChanged = [...res.filesChanged];
    rec.lease.insertions = res.insertions;
    rec.lease.deletions = res.deletions;
    rec.lease.summary = res.summary;
    this.writePersistedRegistry();
    return res;
  }

  /** 零 I/O 同步订单聚合视图（供同步 `governance.view()` 直接使用）。 */
  getCachedOrderDiffSummary(orderIds: readonly string[]): OrderWorktreeDiffSummary {
    const ordered = this.orderedRecordsForOrders(orderIds);
    return buildCachedOrderDiffSummary(orderIds, ordered, this.conflictPreviewCache.get(this.leaseSignature(ordered)) ?? []);
  }

  /** 异步采集订单级聚合 Diff 摘要（含真实 3-way 合并冲突预检，零主仓副作用）。 */
  async collectOrderDiffSummary(orderIds: readonly string[]): Promise<OrderWorktreeDiffSummary> {
    const uniqueOrderIds = [...new Set(orderIds.map((id) => id.trim()).filter(Boolean))];
    const ordered = this.orderedRecordsForOrders(uniqueOrderIds);
    if (ordered.length === 0) return buildCachedOrderDiffSummary(uniqueOrderIds, []);

    const leases: OrderLeaseDiffBreakdown[] = [];
    const existingRecords: ActiveLeaseRecord[] = [];
    const unionFiles = new Set<string>();
    let sumInsertions = 0;
    let sumDeletions = 0;

    for (const rec of ordered) {
      const diff = await this.collectDiffSummary(rec.lease.runId);
      const files = diff ? [...diff.filesChanged] : [];
      const ins = diff?.insertions ?? 0;
      const del = diff?.deletions ?? 0;
      for (const f of files) unionFiles.add(f);
      sumInsertions += ins;
      sumDeletions += del;
      if (existsSync(rec.lease.worktreePath)) existingRecords.push(rec);
      leases.push({
        runId: rec.lease.runId,
        orderId: rec.lease.orderId,
        stepId: rec.lease.stepId,
        attempt: rec.lease.attempt,
        worktreePath: rec.lease.worktreePath,
        upstreamRunIds: [...(rec.lease.upstreamRunIds ?? [])],
        filesChanged: files,
        insertions: ins,
        deletions: del,
        hasChanges: diff?.hasChanges ?? false,
        summary: diff?.summary ?? "",
      });
    }

    let conflicts: WorktreeConflictPreview[] = [];
    let filesChanged = [...unionFiles].sort();
    let insertions = sumInsertions;
    let deletions = sumDeletions;
    let summary = filesChanged.length > 0 ? formatDiffStatLine(filesChanged.length, insertions, deletions) : "";

    if (existingRecords.length > 0 && this.isEligible(this.workspaceDir)) {
      const mainTree = await this.vcs.captureTree(this.workspaceDir);
      const folded = await foldLeasesOntoBaseTree({
        workspaceDir: this.workspaceDir,
        vcs: this.vcs,
        baseTree: mainTree,
        orderedRecords: existingRecords,
        allActiveLeases: this.leases,
        alreadyLandedRunIds: this.landedRunIds,
        supersededTreeByRunId: this.supersededTreeByRunId,
        continueOnConflict: true,
      });
      if (folded.ok) {
        conflicts = folded.conflicts;
        if (conflicts.length === 0) {
          const netDiff = await computeTreeDiffSummary(this.workspaceDir, mainTree, folded.tree);
          filesChanged = netDiff.filesChanged;
          insertions = netDiff.insertions;
          deletions = netDiff.deletions;
          summary = netDiff.summary;
        }
      }
    }

    this.conflictPreviewCache.set(
      this.leaseSignature(ordered),
      conflicts.map((c) => ({ ...c, conflicts: [...c.conflicts] })),
    );
    return {
      orderIds: uniqueOrderIds,
      leaseCount: leases.length,
      filesChanged,
      insertions,
      deletions,
      hasChanges: filesChanged.length > 0,
      summary,
      leases,
      conflicts,
      canLandCleanly: conflicts.length === 0,
    };
  }

  /**
   * 原子化整单一键合入：按拓扑/创建顺序在对象库中完成全部租约的 3-way 合并折叠，
   * 支持 `ownedPaths` 合入前纵深防线校验与 `landMode: "working_tree" | "branch_commit"`。
   */
  async landOrder(
    orderIds: readonly string[],
    acquireMainWriteLock?: () => Promise<() => void>,
    opts: WorktreeLandOptions = {},
  ): Promise<OrderWorktreeLandResult> {
    const landMode: WorktreeLandMode = opts.landMode ?? "working_tree";
    const uniqueOrderIds = [...new Set(orderIds.map((id) => id.trim()).filter(Boolean))];
    const ordered = this.orderedRecordsForOrders(uniqueOrderIds);
    if (ordered.length === 0) {
      return { ok: true, orderIds: uniqueOrderIds, landedRunIds: [], filesChanged: [], insertions: 0, deletions: 0, summary: "", landMode, leases: [] };
    }

    for (const rec of ordered) {
      if (!existsSync(rec.lease.worktreePath)) {
        return {
          ok: false,
          orderIds: uniqueOrderIds,
          failedRunId: rec.lease.runId,
          failedOrderId: rec.lease.orderId,
          failedStepId: rec.lease.stepId,
          conflicts: [],
          reason: `Worktree directory missing: ${rec.lease.worktreePath}`,
          worktreePath: rec.lease.worktreePath,
          landedRunIds: [],
        };
      }
    }

    const perLeaseDiffs = new Map<string, WorktreeDiffSummary>();
    for (const rec of ordered) {
      perLeaseDiffs.set(
        rec.lease.runId,
        (await this.collectDiffSummary(rec.lease.runId)) ?? { filesChanged: [], insertions: 0, deletions: 0, summary: "", hasChanges: false },
      );
    }

    if (opts.forceOverrideOwnedPaths !== true) {
      const violations = checkLeasesOwnedPaths(ordered, perLeaseDiffs);
      if (violations.length > 0) {
        const first = violations[0]!;
        const allViolating = [...new Set(violations.flatMap((v) => v.violatingFiles))].sort();
        return {
          ok: false,
          code: "OUTSIDE_OWNED_PATHS",
          orderIds: uniqueOrderIds,
          failedRunId: first.runId,
          failedOrderId: first.orderId,
          failedStepId: first.stepId,
          conflicts: allViolating,
          ownedPathsViolations: violations,
          reason: `OUTSIDE_OWNED_PATHS: step ${first.stepId} modified files outside ownedPaths (${first.ownedPaths.join(", ")}): ${allViolating.join(", ")}`,
          worktreePath: this.leases.get(first.runId)?.lease.worktreePath,
          landedRunIds: [],
        };
      }
    }

    const releaseMainLock = acquireMainWriteLock ? await acquireMainWriteLock() : () => {};
    try {
      const mainTree = await this.vcs.captureTree(this.workspaceDir);
      const folded = await foldLeasesOntoBaseTree({
        workspaceDir: this.workspaceDir,
        vcs: this.vcs,
        baseTree: mainTree,
        orderedRecords: ordered,
        allActiveLeases: this.leases,
        alreadyLandedRunIds: this.landedRunIds,
        supersededTreeByRunId: this.supersededTreeByRunId,
        continueOnConflict: false,
      });
      if (!folded.ok) {
        return {
          ok: false,
          orderIds: uniqueOrderIds,
          failedRunId: folded.conflict.runId,
          failedOrderId: folded.conflict.orderId,
          failedStepId: folded.conflict.stepId,
          conflicts: folded.conflict.conflicts,
          reason: folded.conflict.reason,
          worktreePath: folded.worktreePath,
          landedRunIds: [],
        };
      }

      const netDiff = await computeTreeDiffSummary(this.workspaceDir, mainTree, folded.tree);
      let mergedSnapRef: string | undefined;
      let branchName: string | undefined;
      let commitHash: string | undefined;
      if (landMode === "branch_commit") {
        const committed = await commitMergedTreeToBranch({
          workspaceDir: this.workspaceDir,
          mergedTree: folded.tree,
          primaryOrderId: uniqueOrderIds[0] ?? ordered[0]!.lease.orderId,
          ...(opts.branchName ? { branchName: opts.branchName } : {}),
          ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
        });
        branchName = committed.branchName;
        commitHash = committed.commitHash;
      } else if (folded.tree !== mainTree) {
        const restored = await restoreMergedTreeSafely({
          workspaceDir: this.workspaceDir,
          vcs: this.vcs,
          mainTree,
          mergedTree: folded.tree,
          runTag: `land_order_${safeRefPart(uniqueOrderIds.join("_"), "order")}`,
          nodeTag: `order_${ordered.length}`,
        });
        mergedSnapRef = restored.mergedSnapRef;
      }
      for (const [upId, tree] of folded.newlySuperseded) this.supersededTreeByRunId.set(upId, tree);

      const landedRunIds: string[] = [];
      const leases: Array<{ runId: string; orderId: string; stepId: string; filesChanged: string[]; summary: string }> = [];
      await this.runSerializedGitOp(async () => {
        for (const rec of ordered) {
          await this.vcs.releaseWorktree(this.workspaceDir, rec.handle);
          this.leases.delete(rec.lease.runId);
          this.landedRunIds.add(rec.lease.runId);
          this.supersededTreeByRunId.delete(rec.lease.runId);
          landedRunIds.push(rec.lease.runId);
          const d = perLeaseDiffs.get(rec.lease.runId);
          leases.push({ runId: rec.lease.runId, orderId: rec.lease.orderId, stepId: rec.lease.stepId, filesChanged: d ? [...d.filesChanged] : [], summary: d?.summary ?? "" });
        }
        await runGit(this.workspaceDir, ["worktree", "prune"], { allowFailure: true });
      });

      this.conflictPreviewCache.clear();
      this.writePersistedRegistry();
      return {
        ok: true,
        orderIds: uniqueOrderIds,
        landedRunIds,
        filesChanged: netDiff.filesChanged,
        insertions: netDiff.insertions,
        deletions: netDiff.deletions,
        summary: netDiff.summary,
        landMode,
        ...(mergedSnapRef ? { mergedSnapRef } : {}),
        ...(branchName ? { branchName } : {}),
        ...(commitHash ? { commitHash } : {}),
        leases,
      };
    } finally {
      releaseMainLock();
    }
  }

  /** 持短暂主工作区串行写锁，经 3-way merge 合入单条 worktree 租约（支持 ownedPaths 校验与 branch_commit）。 */
  async land(
    runId: string,
    acquireMainWriteLock: () => Promise<() => void>,
    opts: WorktreeLandOptions = {},
  ): Promise<WorktreeLandResult> {
    const landMode: WorktreeLandMode = opts.landMode ?? "working_tree";
    const rec = this.leases.get(runId);
    if (!rec) return { ok: false, conflicts: [], reason: `Unknown worktree lease: ${runId}` };
    if (!existsSync(rec.lease.worktreePath)) {
      this.leases.delete(runId);
      this.writePersistedRegistry();
      return { ok: false, conflicts: [], reason: `Worktree directory missing: ${rec.lease.worktreePath}` };
    }

    const diff = await this.collectDiffSummary(runId);
    if (opts.forceOverrideOwnedPaths !== true && diff) {
      const violations = checkLeasesOwnedPaths([rec], new Map([[runId, diff]]));
      if (violations.length > 0) {
        const v = violations[0]!;
        return {
          ok: false,
          code: "OUTSIDE_OWNED_PATHS",
          conflicts: v.violatingFiles,
          ownedPathsViolations: violations,
          reason: `OUTSIDE_OWNED_PATHS: step ${v.stepId} modified files outside ownedPaths (${v.ownedPaths.join(", ")}): ${v.violatingFiles.join(", ")}`,
          worktreePath: rec.lease.worktreePath,
        };
      }
    }

    const releaseMainLock = await acquireMainWriteLock();
    try {
      if (diff && !diff.hasChanges && landMode === "working_tree") {
        await this.releaseAndRecordLanded(rec);
        return { ok: true, filesChanged: [], summary: diff.summary, landMode };
      }

      const mainTree = await this.vcs.captureTree(this.workspaceDir);
      const folded = await foldLeasesOntoBaseTree({
        workspaceDir: this.workspaceDir,
        vcs: this.vcs,
        baseTree: mainTree,
        orderedRecords: [rec],
        allActiveLeases: this.leases,
        alreadyLandedRunIds: this.landedRunIds,
        supersededTreeByRunId: this.supersededTreeByRunId,
        continueOnConflict: false,
      });
      if (!folded.ok) {
        return { ok: false, conflicts: folded.conflict.conflicts, reason: folded.conflict.reason, worktreePath: rec.lease.worktreePath };
      }

      let mergedSnapRef: string | undefined;
      let branchName: string | undefined;
      let commitHash: string | undefined;
      if (landMode === "branch_commit") {
        const committed = await commitMergedTreeToBranch({
          workspaceDir: this.workspaceDir,
          mergedTree: folded.tree,
          primaryOrderId: rec.lease.orderId,
          ...(opts.branchName ? { branchName: opts.branchName } : {}),
          ...(opts.commitMessage ? { commitMessage: opts.commitMessage } : {}),
        });
        branchName = committed.branchName;
        commitHash = committed.commitHash;
      } else if (folded.tree !== mainTree) {
        const restored = await restoreMergedTreeSafely({
          workspaceDir: this.workspaceDir,
          vcs: this.vcs,
          mainTree,
          mergedTree: folded.tree,
          runTag: safeRefPart(runId, "run"),
          nodeTag: safeRefPart(rec.handle.id, "wt"),
        });
        mergedSnapRef = restored.mergedSnapRef;
      }
      for (const [upId, tree] of folded.newlySuperseded) this.supersededTreeByRunId.set(upId, tree);

      await this.releaseAndRecordLanded(rec);
      return {
        ok: true,
        filesChanged: diff?.filesChanged ?? [],
        summary: diff?.summary ?? "",
        landMode,
        ...(mergedSnapRef ? { mergedSnapRef } : {}),
        ...(branchName ? { branchName } : {}),
        ...(commitHash ? { commitHash } : {}),
      };
    } finally {
      releaseMainLock();
    }
  }

  private async releaseAndRecordLanded(rec: ActiveLeaseRecord): Promise<void> {
    await this.runSerializedGitOp(() => this.vcs.releaseWorktree(this.workspaceDir, rec.handle));
    this.leases.delete(rec.lease.runId);
    this.landedRunIds.add(rec.lease.runId);
    this.supersededTreeByRunId.delete(rec.lease.runId);
    this.conflictPreviewCache.clear();
    this.writePersistedRegistry();
  }

  /** 丢弃指定运行的隔离 worktree，确保主工作区 100% 零改动。 */
  async discard(runId: string): Promise<boolean> {
    const rec = this.leases.get(runId);
    if (rec) {
      await this.runSerializedGitOp(() => this.vcs.releaseWorktree(this.workspaceDir, rec.handle));
      this.leases.delete(runId);
      this.supersededTreeByRunId.delete(runId);
      this.conflictPreviewCache.clear();
      this.writePersistedRegistry();
      return true;
    }
    const persisted = this.readPersistedRegistry();
    const stale = persisted[runId];
    if (!stale) return false;
    await this.releasePersistedLease(stale);
    delete persisted[runId];
    this.rewritePersistedLeases(persisted);
    return true;
  }

  /** 清理属于指定订单的全部隔离 worktree。 */
  async discardOrder(orderId: string): Promise<number> {
    const targetIds = new Set<string>();
    for (const [runId, rec] of this.leases) if (rec.lease.orderId === orderId) targetIds.add(runId);
    for (const [runId, lease] of Object.entries(this.readPersistedRegistry())) {
      if (lease.orderId === orderId) targetIds.add(runId);
    }
    let count = 0;
    for (const runId of targetIds) if (await this.discard(runId)) count++;
    return count;
  }

  /**
   * GV-1：启动再水化 + 孤儿清理。
   * - 对属于活跃任务、已完成且目录与基线快照均完好的未合入 worktree 进行再水化（保留跨重启未落盘成果）；
   * - 仅物理清理崩溃中断/孤儿/终态任务遗留的 worktree。
   */
  async recoverLeasesOnBoot(opts?: {
    isActiveOrder?: (orderId: string) => boolean;
  }): Promise<{ rehydrated: number; pruned: number; rehydratedRunIds: string[]; prunedRunIds: string[] }> {
    const persisted = this.readPersistedRegistry();
    const discoveredActive = opts?.isActiveOrder ? null : discoverActiveGovernanceOrderIds(this.workspaceDir);
    const isActiveOrder = opts?.isActiveOrder
      ?? (discoveredActive !== null ? (orderId: string) => discoveredActive.has(orderId) : undefined);

    const rehydratedRunIds: string[] = [];
    const prunedRunIds: string[] = [];
    const remaining: Record<string, WorktreeLease> = {};

    for (const [runId, lease] of Object.entries(persisted)) {
      if (this.leases.has(runId)) {
        remaining[runId] = this.leases.get(runId)!.lease;
        continue;
      }
      const hasDir = existsSync(lease.worktreePath);
      const isCompleted = lease.completed === true;
      const orderStillActive = isActiveOrder ? isActiveOrder(lease.orderId) : true;
      let baseValid = false;
      if (hasDir && isCompleted && orderStillActive && this.isEligible(this.workspaceDir)) {
        const refCheck = await runGitText(
          this.workspaceDir,
          ["rev-parse", "--verify", `${lease.baseSnapRef || lease.baseHead}^{tree}`],
          { allowFailure: true },
        );
        baseValid = refCheck.code === 0;
      }

      if (hasDir && isCompleted && orderStillActive && baseValid) {
        this.leases.set(runId, { lease: cloneLease(lease), handle: leaseToDetachedHandle(lease) });
        await this.collectDiffSummary(runId).catch(() => undefined);
        remaining[runId] = this.leases.get(runId)!.lease;
        rehydratedRunIds.push(runId);
      } else {
        await this.releasePersistedLease(lease);
        prunedRunIds.push(runId);
      }
    }

    this.conflictPreviewCache.clear();
    this.rewritePersistedLeases(remaining);
    if (prunedRunIds.length > 0) await this.pruneGitWorktrees();
    return {
      rehydrated: rehydratedRunIds.length,
      pruned: prunedRunIds.length,
      rehydratedRunIds,
      prunedRunIds,
    };
  }

  /** 兼容旧签名：执行启动恢复并返回被清理的孤儿 worktree 数量。 */
  async recoverStaleLeases(opts?: { isActiveOrder?: (orderId: string) => boolean }): Promise<number> {
    return (await this.recoverLeasesOnBoot(opts)).pruned;
  }

  /** GV-1：切换工作区或平稳卸载时的清理：清理未完成孤儿，持久化保留已完成未合入租约以便切回时再水化。 */
  async cleanupOnWorkspaceSwitch(): Promise<{ preserved: number; pruned: number }> {
    const preserved: Record<string, WorktreeLease> = {};
    let pruned = 0;
    for (const [runId, rec] of [...this.leases.entries()]) {
      if (rec.lease.completed === true && existsSync(rec.lease.worktreePath)) {
        preserved[runId] = cloneLease(rec.lease);
      } else {
        await this.runSerializedGitOp(() => this.vcs.releaseWorktree(this.workspaceDir, rec.handle)).catch(() => undefined);
        pruned += 1;
      }
    }
    this.leases.clear();
    this.conflictPreviewCache.clear();
    this.persistLeasesMap(preserved);
    await this.pruneGitWorktrees();
    return { preserved: Object.keys(preserved).length, pruned };
  }

  /** 关闭/停止时回收池内与磁盘登记的全部 worktree。 */
  async disposeAll(): Promise<void> {
    const runIds = new Set<string>([...this.leases.keys(), ...Object.keys(this.readPersistedRegistry())]);
    for (const runId of runIds) {
      try {
        await this.discard(runId);
      } catch {
        /* 尽力清理其余 worktree */
      }
    }
    this.leases.clear();
    this.conflictPreviewCache.clear();
    this.writePersistedRegistry();
    await this.pruneGitWorktrees();
  }

  private async pruneGitWorktrees(): Promise<void> {
    if (!this.isEligible(this.workspaceDir)) return;
    await this.runSerializedGitOp(async () => {
      await runGit(this.workspaceDir, ["worktree", "prune"], { allowFailure: true });
    }).catch(() => undefined);
  }

  private async releasePersistedLease(lease: WorktreeLease): Promise<void> {
    await this.runSerializedGitOp(() => this.vcs.releaseWorktree(this.workspaceDir, leaseToDetachedHandle(lease)));
  }

  private rewritePersistedLeases(remaining: Record<string, WorktreeLease>): void {
    const merged: Record<string, WorktreeLease> = { ...remaining };
    for (const [runId, rec] of this.leases) merged[runId] = rec.lease;
    this.persistLeasesMap(merged);
  }
}
