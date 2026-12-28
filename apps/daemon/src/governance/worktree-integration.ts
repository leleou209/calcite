/**
 * @calcite/daemon · Worktree Integration & Order-Level Merge Engine
 *
 * 为 `GovernanceWorktreePool` 提供：
 * 1. 堆叠/集成 Worktree 基线构建（纯 Git 对象库 3-way `merge-tree`，绝不触碰主工作区）；
 * 2. 拓扑排序与上游租约传递闭包解析（支持跨兄弟/多跳依赖与 `orderIds` 自动汇聚）；
 * 3. 订单级聚合 Diff 预览（含真实 3-way 冲突预检）与同步缓存投影（供 `governance.view()` 零 I/O 消费）；
 * 4. 原子化整单合入的树折叠与安全回滚落盘原语。
 */
import { existsSync } from "node:fs";
import type { WorktreeHandle } from "@calcite/contract";
import { GitShadowVcs, runGit, runGitText, VcsError } from "@calcite/vcs";

export interface WorktreeAllocateKey {
  runId: string;
  orderId: string;
  stepId: string;
  attempt: number;
  /** 显式上游 runId 列表（按依赖顺序）；在对象库中 3-way 合成临时集成基线树并检出新 worktree。 */
  upstreamRunIds?: readonly string[];
  /** 可选关联订单范围；未显式传入 `upstreamRunIds` 时，自动集成这些订单下已有的活跃未合入租约。 */
  orderIds?: readonly string[];
  /** GV-1：声明的文件写归属白名单，持久化至租约并作为合入前纵深防线校验。 */
  ownedPaths?: readonly string[];
}

export interface WorktreeLease {
  runId: string;
  orderId: string;
  stepId: string;
  attempt: number;
  worktreePath: string;
  baseHead: string;
  createdAt: number;
  worktreeId: string;
  baseSnapRef: string;
  /** 堆叠集成前的原始主仓基线快照 ref（非堆叠时等于 `baseSnapRef`）。 */
  rootBaseSnapRef?: string;
  /** 分配时已折入集成基线的活跃上游 runId 列表（拓扑顺序）。 */
  upstreamRunIds?: string[];
  /** GV-1：该步骤允许修改的工作区相对路径/目录/glob 白名单。 */
  ownedPaths?: string[];
  /** GV-1：该隔离工作树对应步骤是否已正常完成（用于重启后安全再水化未合入成果，而非盲删）。 */
  completed?: boolean;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
  summary?: string;
}

export interface WorktreeDiffSummary {
  filesChanged: string[];
  insertions: number;
  deletions: number;
  summary: string;
  hasChanges: boolean;
}

export type WorktreeLandResult =
  | {
      ok: true;
      filesChanged: string[];
      summary: string;
      mergedSnapRef?: string;
      landMode?: "working_tree" | "branch_commit";
      branchName?: string;
      commitHash?: string;
    }
  | {
      ok: false;
      code?: "OUTSIDE_OWNED_PATHS";
      conflicts: string[];
      ownedPathsViolations?: Array<{
        runId: string;
        orderId: string;
        stepId: string;
        ownedPaths: string[];
        violatingFiles: string[];
      }>;
      reason: string;
      worktreePath?: string;
    };

export interface OrderLeaseDiffBreakdown {
  runId: string;
  orderId: string;
  stepId: string;
  attempt: number;
  worktreePath: string;
  upstreamRunIds: string[];
  filesChanged: string[];
  insertions: number;
  deletions: number;
  hasChanges: boolean;
  summary: string;
}

export interface WorktreeConflictPreview {
  runId: string;
  orderId: string;
  stepId: string;
  conflicts: string[];
  reason: string;
}

export interface OrderWorktreeDiffSummary {
  orderIds: string[];
  leaseCount: number;
  filesChanged: string[];
  insertions: number;
  deletions: number;
  hasChanges: boolean;
  summary: string;
  leases: OrderLeaseDiffBreakdown[];
  conflicts: WorktreeConflictPreview[];
  canLandCleanly: boolean;
}

export type OrderWorktreeLandResult =
  | {
      ok: true;
      orderIds: string[];
      landedRunIds: string[];
      filesChanged: string[];
      insertions: number;
      deletions: number;
      summary: string;
      mergedSnapRef?: string;
      landMode?: "working_tree" | "branch_commit";
      branchName?: string;
      commitHash?: string;
      leases: Array<{ runId: string; orderId: string; stepId: string; filesChanged: string[]; summary: string }>;
    }
  | {
      ok: false;
      code?: "OUTSIDE_OWNED_PATHS";
      orderIds: string[];
      failedRunId: string;
      failedOrderId: string;
      failedStepId: string;
      conflicts: string[];
      ownedPathsViolations?: Array<{
        runId: string;
        orderId: string;
        stepId: string;
        ownedPaths: string[];
        violatingFiles: string[];
      }>;
      reason: string;
      worktreePath?: string;
      landedRunIds: string[];
    };

export class WorktreeIntegrationConflictError extends Error {
  readonly code = "WORKTREE_INTEGRATION_CONFLICT" as const;
  readonly conflicts: string[];
  readonly upstreamRunIds: string[];
  readonly conflictingRunId: string;
  readonly orderId: string;
  readonly stepId: string;

  constructor(params: {
    conflicts: string[];
    upstreamRunIds: string[];
    conflictingRunId: string;
    orderId: string;
    stepId: string;
    reason?: string;
  }) {
    const fileList = params.conflicts.length > 0 ? params.conflicts.join(", ") : "(unknown)";
    super(
      params.reason ??
        `Worktree integration conflict while stacking upstream run ${params.conflictingRunId} for step ${params.stepId}: ${fileList}`,
    );
    this.name = "WorktreeIntegrationConflictError";
    this.conflicts = [...params.conflicts];
    this.upstreamRunIds = [...params.upstreamRunIds];
    this.conflictingRunId = params.conflictingRunId;
    this.orderId = params.orderId;
    this.stepId = params.stepId;
  }
}

export interface ActiveLeaseRecord {
  lease: WorktreeLease;
  handle: WorktreeHandle;
  /** 堆叠分配瞬间记录的各上游租约树快照 OID，用于单租约无假冲突合入/替代检测。 */
  upstreamTreeHashes?: Record<string, string>;
}

export type MergeTreeResult = { ok: true; tree: string } | { ok: false; conflicts: string[] };

export function toPosixPath(p: string): string {
  return p.replace(/\\/g, "/");
}

export function isInternalWorktreePath(relPath: string): boolean {
  const norm = toPosixPath(relPath).replace(/^\.\/+/, "");
  return norm === ".calcite" || norm.startsWith(".calcite/") || norm === ".git" || norm.startsWith(".git/");
}

export function parseNumstatZ(buf: Buffer): { insertions: number; deletions: number } {
  const tokens = buf.toString("utf8").split("\0");
  let insertions = 0;
  let deletions = 0;
  for (let i = 0; i < tokens.length; ) {
    const token = tokens[i++];
    if (!token) continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    let relPath = parts.slice(2).join("\t");
    if (relPath === "") {
      i++;
      relPath = tokens[i++] ?? "";
    }
    if (!relPath || isInternalWorktreePath(relPath)) continue;
    const add = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10);
    const del = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10);
    if (Number.isFinite(add)) insertions += add;
    if (Number.isFinite(del)) deletions += del;
  }
  return { insertions, deletions };
}

export function formatDiffStatLine(filesCount: number, insertions: number, deletions: number): string {
  if (filesCount === 0 && insertions === 0 && deletions === 0) return "";
  return (
    `${filesCount} file${filesCount === 1 ? "" : "s"} changed, ` +
    `${insertions} insertion${insertions === 1 ? "" : "s"}(+), ` +
    `${deletions} deletion${deletions === 1 ? "" : "s"}(-)`
  );
}

/** 按上游依赖拓扑排序租约；无依赖关系时按调用顺序提示 / createdAt / runId 稳定排序。 */
export function topologicalSortLeases(
  records: readonly ActiveLeaseRecord[],
  orderHint?: ReadonlyMap<string, number>,
): ActiveLeaseRecord[] {
  if (records.length <= 1) return [...records];
  const byId = new Map(records.map((rec) => [rec.lease.runId, rec]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const rec of records) {
    inDegree.set(rec.lease.runId, 0);
    dependents.set(rec.lease.runId, []);
  }
  for (const rec of records) {
    const seenUps = new Set<string>();
    for (const upId of rec.lease.upstreamRunIds ?? []) {
      if (upId === rec.lease.runId || seenUps.has(upId) || !byId.has(upId)) continue;
      seenUps.add(upId);
      inDegree.set(rec.lease.runId, (inDegree.get(rec.lease.runId) ?? 0) + 1);
      dependents.get(upId)!.push(rec.lease.runId);
    }
  }

  const compareIds = (aId: string, bId: string): number => {
    const ha = orderHint?.get(aId);
    const hb = orderHint?.get(bId);
    if (ha !== undefined && hb !== undefined && ha !== hb) return ha - hb;
    const a = byId.get(aId)!.lease;
    const b = byId.get(bId)!.lease;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  };

  const ready = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id).sort(compareIds);
  const ordered: ActiveLeaseRecord[] = [];
  const emitted = new Set<string>();
  while (ready.length > 0) {
    const id = ready.shift()!;
    if (emitted.has(id)) continue;
    emitted.add(id);
    ordered.push(byId.get(id)!);
    for (const depId of dependents.get(id) ?? []) {
      const nextDeg = (inDegree.get(depId) ?? 1) - 1;
      inDegree.set(depId, nextDeg);
      if (nextDeg === 0) {
        ready.push(depId);
        ready.sort(compareIds);
      }
    }
  }
  if (ordered.length < records.length) {
    for (const id of [...byId.keys()].filter((k) => !emitted.has(k)).sort(compareIds)) {
      ordered.push(byId.get(id)!);
    }
  }
  return ordered;
}

/** 解析本次 `allocate` 需要折入集成基线的活跃上游租约集合（含传递上游，拓扑有序）。 */
export function resolveUpstreamLeaseRecords(
  allLeases: ReadonlyMap<string, ActiveLeaseRecord>,
  key: WorktreeAllocateKey,
): ActiveLeaseRecord[] {
  const seedIds: string[] = [];
  const orderHint = new Map<string, number>();

  if (key.upstreamRunIds !== undefined) {
    for (const rawId of key.upstreamRunIds) {
      const id = rawId.trim();
      if (!id || id === key.runId || orderHint.has(id)) continue;
      orderHint.set(id, seedIds.length);
      seedIds.push(id);
    }
  } else if (key.orderIds !== undefined && key.orderIds.length > 0) {
    const targetOrders = new Set(key.orderIds.map((id) => id.trim()).filter(Boolean));
    for (const [runId, rec] of allLeases) {
      if (runId !== key.runId && targetOrders.has(rec.lease.orderId)) seedIds.push(runId);
    }
  }
  if (seedIds.length === 0) return [];

  const collected = new Map<string, ActiveLeaseRecord>();
  const queue = [...seedIds];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (id === key.runId || collected.has(id)) continue;
    const rec = allLeases.get(id);
    if (!rec || !existsSync(rec.lease.worktreePath)) continue;
    collected.set(id, rec);
    for (const upId of rec.lease.upstreamRunIds ?? []) {
      if (upId !== key.runId && !collected.has(upId)) queue.push(upId);
    }
  }
  return topologicalSortLeases([...collected.values()], orderHint);
}

/** 纯对象库 3-way `git merge-tree --write-tree`（绝不修改主工作区或 `.git/index`）。 */
export async function mergeTrees3Way(
  workspaceDir: string,
  baseTreeOrRef: string,
  oursTree: string,
  theirsTree: string,
): Promise<MergeTreeResult> {
  if (oursTree === theirsTree) return { ok: true, tree: oursTree };
  const merged = await runGit(
    workspaceDir,
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${baseTreeOrRef}`, oursTree, theirsTree],
    { allowFailure: true },
  );
  const stdout = merged.stdout.toString("utf8");
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const treeHash = lines[0] ?? "";

  if (merged.code === 0) {
    if (!/^[0-9a-f]{40,64}$/.test(treeHash)) {
      throw new VcsError("git_failed", `merge-tree 成功但未返回 tree：${stdout.slice(0, 200)}`);
    }
    return { ok: true, tree: treeHash };
  }
  if (merged.code === 1) {
    const conflicts: string[] = [];
    for (const line of lines.slice(1)) {
      if (line.startsWith("Auto-merging") || line.startsWith("CONFLICT") || /^[0-9a-f]{40,64}$/.test(line)) continue;
      const norm = toPosixPath(line);
      if (norm && !isInternalWorktreePath(norm)) conflicts.push(norm);
    }
    if (conflicts.length === 0) {
      const combined = `${stdout}\n${merged.stderr.toString("utf8")}`;
      for (const match of combined.matchAll(/CONFLICT \([^)]*\): (?:Merge conflict in|.*?)\s+([^\r\n]+)$/gm)) {
        const norm = toPosixPath(match[1]?.trim() ?? "");
        if (norm && !isInternalWorktreePath(norm)) conflicts.push(norm);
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

/** 计算两棵 Git 树对象之间的精确变更清单与增删行统计（零工作区副作用）。 */
export async function computeTreeDiffSummary(
  workspaceDir: string,
  treeA: string,
  treeB: string,
): Promise<WorktreeDiffSummary> {
  if (treeA === treeB) {
    return { filesChanged: [], insertions: 0, deletions: 0, summary: "", hasChanges: false };
  }
  const [namesOut, numstatOut, statOut] = await Promise.all([
    runGit(workspaceDir, ["diff", "--name-only", "-z", treeA, treeB], { allowFailure: true }),
    runGit(workspaceDir, ["diff", "--numstat", "-z", treeA, treeB], { allowFailure: true }),
    runGitText(workspaceDir, ["diff", "--stat", treeA, treeB], { allowFailure: true }),
  ]);
  const filesChanged =
    namesOut.code === 0
      ? [...new Set(namesOut.stdout.toString("utf8").split("\0").map(toPosixPath).filter((p) => p.length > 0 && !isInternalWorktreePath(p)))].sort()
      : [];
  const { insertions, deletions } = numstatOut.code === 0 ? parseNumstatZ(numstatOut.stdout) : { insertions: 0, deletions: 0 };
  const hasChanges = filesChanged.length > 0;
  const rawStat = statOut.code === 0 ? statOut.stdout.trim() : "";
  return {
    filesChanged,
    insertions,
    deletions,
    summary: hasChanges ? rawStat || formatDiffStatLine(filesChanged.length, insertions, deletions) : "",
    hasChanges,
  };
}

export interface FoldLeasesParams {
  workspaceDir: string;
  vcs: GitShadowVcs;
  baseTree: string;
  orderedRecords: readonly ActiveLeaseRecord[];
  allActiveLeases: ReadonlyMap<string, ActiveLeaseRecord>;
  alreadyLandedRunIds: ReadonlySet<string>;
  supersededTreeByRunId: ReadonlyMap<string, string>;
  continueOnConflict?: boolean;
}

export type FoldLeasesResult =
  | { ok: true; tree: string; capturedTrees: Map<string, string>; conflicts: WorktreeConflictPreview[]; newlySuperseded: Map<string, string> }
  | { ok: false; conflict: WorktreeConflictPreview; worktreePath: string; capturedTrees: Map<string, string> };

function makeConflictPreview(lease: WorktreeLease, conflicts: string[]): WorktreeConflictPreview {
  return {
    runId: lease.runId,
    orderId: lease.orderId,
    stepId: lease.stepId,
    conflicts,
    reason: conflicts.length > 0 ? `3-way merge conflict in ${conflicts.join(", ")}` : "3-way merge conflict",
  };
}

/** 按拓扑顺序将一组 worktree 租约依次 3-way 折叠到基线树上（纯 Git 对象库操作，零主仓副作用）。 */
export async function foldLeasesOntoBaseTree(params: FoldLeasesParams): Promise<FoldLeasesResult> {
  const {
    workspaceDir,
    vcs,
    orderedRecords,
    allActiveLeases,
    alreadyLandedRunIds,
    supersededTreeByRunId,
    continueOnConflict = false,
  } = params;

  let accTree = params.baseTree;
  const capturedTrees = new Map<string, string>();
  const foldedRunIds = new Set<string>();
  const newlySuperseded = new Map<string, string>();
  const conflicts: WorktreeConflictPreview[] = [];

  for (const rec of orderedRecords) {
    const { lease } = rec;
    const leaseTree = await vcs.captureTree(lease.worktreePath);
    capturedTrees.set(lease.runId, leaseTree);

    const priorSupersededTree = supersededTreeByRunId.get(lease.runId) ?? newlySuperseded.get(lease.runId);
    if (priorSupersededTree !== undefined) {
      if (leaseTree === priorSupersededTree) {
        foldedRunIds.add(lease.runId);
        continue;
      }
      const deltaMerge = await mergeTrees3Way(workspaceDir, priorSupersededTree, accTree, leaseTree);
      if (deltaMerge.ok) {
        accTree = deltaMerge.tree;
        foldedRunIds.add(lease.runId);
        continue;
      }
      const conflict = makeConflictPreview(lease, deltaMerge.conflicts);
      if (!continueOnConflict) return { ok: false, conflict, worktreePath: lease.worktreePath, capturedTrees };
      conflicts.push(conflict);
      continue;
    }

    let mergeRes = await mergeTrees3Way(workspaceDir, lease.baseSnapRef, accTree, leaseTree);
    // 堆叠下游先于上游合入且修改了上游同文件时，回退至 rootBaseSnapRef 并登记被替代的上游树快照。
    if (!mergeRes.ok && lease.rootBaseSnapRef && (lease.upstreamRunIds?.length ?? 0) > 0) {
      const unfoldedActiveUps = (lease.upstreamRunIds ?? []).filter(
        (upId) => !foldedRunIds.has(upId) && !alreadyLandedRunIds.has(upId) && allActiveLeases.has(upId),
      );
      if (unfoldedActiveUps.length > 0) {
        const rootMerge = await mergeTrees3Way(workspaceDir, lease.rootBaseSnapRef, accTree, leaseTree);
        if (rootMerge.ok) {
          mergeRes = rootMerge;
          for (const upId of unfoldedActiveUps) {
            const upTree = rec.upstreamTreeHashes?.[upId];
            if (upTree) newlySuperseded.set(upId, upTree);
          }
        }
      }
    }

    if (mergeRes.ok) {
      accTree = mergeRes.tree;
      foldedRunIds.add(lease.runId);
      continue;
    }
    const conflict = makeConflictPreview(lease, mergeRes.conflicts);
    if (!continueOnConflict) return { ok: false, conflict, worktreePath: lease.worktreePath, capturedTrees };
    conflicts.push(conflict);
  }
  return { ok: true, tree: accTree, capturedTrees, conflicts, newlySuperseded };
}

/** 为堆叠步骤合成临时集成基线快照 ref（纯对象库 3-way 合并，绝不触碰主工作区）。 */
export async function buildIntegratedBaseSnapshot(params: {
  workspaceDir: string;
  vcs: GitShadowVcs;
  key: WorktreeAllocateKey;
  safeRun: string;
  safeNode: string;
  upstreamRecords: readonly ActiveLeaseRecord[];
  allActiveLeases: ReadonlyMap<string, ActiveLeaseRecord>;
  alreadyLandedRunIds: ReadonlySet<string>;
  supersededTreeByRunId: ReadonlyMap<string, string>;
}): Promise<{
  baseSnapRef: string;
  rootBaseSnapRef: string;
  upstreamRunIds: string[];
  upstreamTreeHashes: Record<string, string>;
}> {
  const { workspaceDir, vcs, key, safeRun, safeNode, upstreamRecords } = params;
  const mainTree = await vcs.captureTree(workspaceDir);
  const rootCommit = await vcs.createCommit(workspaceDir, mainTree, `calcite-root-base run=${safeRun} node=${safeNode}`);
  const rootBaseSnapRef = await vcs.createSnapshotRef(workspaceDir, safeRun, `${safeNode}-root`, "before", rootCommit);

  const folded = await foldLeasesOntoBaseTree({
    workspaceDir,
    vcs,
    baseTree: mainTree,
    orderedRecords: upstreamRecords,
    allActiveLeases: params.allActiveLeases,
    alreadyLandedRunIds: params.alreadyLandedRunIds,
    supersededTreeByRunId: params.supersededTreeByRunId,
    continueOnConflict: false,
  });
  if (!folded.ok) {
    throw new WorktreeIntegrationConflictError({
      conflicts: folded.conflict.conflicts,
      upstreamRunIds: upstreamRecords.map((r) => r.lease.runId),
      conflictingRunId: folded.conflict.runId,
      orderId: key.orderId,
      stepId: key.stepId,
    });
  }

  const integratedCommit = await vcs.createCommit(workspaceDir, folded.tree, `calcite-integrated-base run=${safeRun} node=${safeNode}`);
  const baseSnapRef = await vcs.createSnapshotRef(workspaceDir, safeRun, `${safeNode}-integrated`, "before", integratedCommit);
  const upstreamTreeHashes: Record<string, string> = {};
  for (const [runId, tree] of folded.capturedTrees) upstreamTreeHashes[runId] = tree;

  return {
    baseSnapRef,
    rootBaseSnapRef,
    upstreamRunIds: upstreamRecords.map((r) => r.lease.runId),
    upstreamTreeHashes,
  };
}

/** 将合并后的目标树原子落盘到主工作区；写入异常时自动回滚至合入前快照。 */
export async function restoreMergedTreeSafely(params: {
  workspaceDir: string;
  vcs: GitShadowVcs;
  mainTree: string;
  mergedTree: string;
  runTag: string;
  nodeTag: string;
}): Promise<{ mergedSnapRef: string }> {
  const { workspaceDir, vcs, mainTree, mergedTree, runTag, nodeTag } = params;
  const beforeCommit = await vcs.createCommit(workspaceDir, mainTree, `calcite-premerge ${nodeTag}`);
  const beforeRef = await vcs.createSnapshotRef(workspaceDir, runTag, `${nodeTag}-premerge`, "before", beforeCommit);
  const mergedCommit = await vcs.createCommit(workspaceDir, mergedTree, `calcite-merge ${nodeTag}`);
  const mergedSnapRef = await vcs.createSnapshotRef(workspaceDir, runTag, `${nodeTag}-merge`, "after", mergedCommit);
  try {
    await vcs.restoreSnapshot(workspaceDir, mergedSnapRef, { mode: "hard" });
  } catch (err) {
    await vcs.restoreSnapshot(workspaceDir, beforeRef, { mode: "hard" }).catch(() => undefined);
    throw err;
  }
  return { mergedSnapRef };
}

/** 零 I/O 同步聚合订单 Diff 视图（供同步 `governance.view()` 直接调用）。 */
export function buildCachedOrderDiffSummary(
  orderIds: readonly string[],
  orderedRecords: readonly ActiveLeaseRecord[],
  cachedConflicts: readonly WorktreeConflictPreview[] = [],
): OrderWorktreeDiffSummary {
  const uniqueOrderIds = [...new Set(orderIds.map((id) => id.trim()).filter(Boolean))];
  const filesSet = new Set<string>();
  let insertions = 0;
  let deletions = 0;
  const leases: OrderLeaseDiffBreakdown[] = [];

  for (const rec of orderedRecords) {
    const l = rec.lease;
    const files = l.filesChanged ? [...l.filesChanged] : [];
    const ins = l.insertions ?? 0;
    const del = l.deletions ?? 0;
    for (const f of files) filesSet.add(f);
    insertions += ins;
    deletions += del;
    leases.push({
      runId: l.runId,
      orderId: l.orderId,
      stepId: l.stepId,
      attempt: l.attempt,
      worktreePath: l.worktreePath,
      upstreamRunIds: [...(l.upstreamRunIds ?? [])],
      filesChanged: files,
      insertions: ins,
      deletions: del,
      hasChanges: files.length > 0,
      summary: l.summary ?? "",
    });
  }

  const filesChanged = [...filesSet].sort();
  const conflicts = cachedConflicts.map((c) => ({ ...c, conflicts: [...c.conflicts] }));
  return {
    orderIds: uniqueOrderIds,
    leaseCount: leases.length,
    filesChanged,
    insertions,
    deletions,
    hasChanges: filesChanged.length > 0,
    summary: filesChanged.length > 0 ? formatDiffStatLine(filesChanged.length, insertions, deletions) : "",
    leases,
    conflicts,
    canLandCleanly: conflicts.length === 0,
  };
}
