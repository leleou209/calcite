/**
 * GV-1 · Worktree Unified Diff Hunks, Owned-Paths Pre-Land Gate,
 * `branch_commit` Pure-Plumbing Landing & Boot Active-Order Discovery.
 *
 * Extracted as a cohesive sibling module of `worktree-pool.ts` so every
 * governance module remains cleanly <= 800 lines.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeHandle } from "@calcite/contract";
import { findOwnedPathsViolations } from "@calcite/node-agent";
import { writeFileAtomic } from "@calcite/store";
import { GitShadowVcs, runGit, runGitText, VcsError } from "@calcite/vcs";
import {
  formatDiffStatLine,
  isInternalWorktreePath,
  parseNumstatZ,
  toPosixPath,
  type ActiveLeaseRecord,
  type OrderWorktreeDiffSummary,
  type WorktreeConflictPreview,
  type WorktreeDiffSummary,
  type WorktreeLease,
} from "./worktree-integration.ts";

const MAX_UNTRACKED_LINE_SCAN_BYTES = 2 * 1024 * 1024;
const GIT_SYNC_TIMEOUT_MS = 5_000;

function normalizeFsPath(p: string): string {
  const real = realpathSync(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** 将任意业务 ID 规整为 Git ref 安全段（避免冒号/斜杠/空格触发 unsafe_ref）。 */
export function safeRefPart(raw: string, fallback: string): string {
  const cleaned = String(raw ?? "").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
  const needsHash = cleaned.length === 0 || cleaned !== raw || raw.length > 48;
  const suffix = needsHash ? `_${createHash("sha256").update(String(raw ?? "")).digest("hex").slice(0, 10)}` : "";
  return `${cleaned || fallback}${suffix}`;
}

/** 同步验证目录是否为包含有效 HEAD 提交的 Git 仓库根（非 Git / 空仓库安全返回 false）。 */
export function isGitWorktreeEligible(workspaceDir: string): boolean {
  if (typeof workspaceDir !== "string" || workspaceDir.trim().length === 0 || !existsSync(workspaceDir)) return false;
  const execOpts = {
    cwd: workspaceDir,
    encoding: "utf8" as const,
    shell: false,
    windowsHide: true,
    timeout: GIT_SYNC_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
  };
  try {
    const lines = execFileSync("git", ["-c", "core.longpaths=true", "rev-parse", "--is-inside-work-tree", "--show-toplevel"], execOpts)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines[0] !== "true" || !lines[1] || normalizeFsPath(lines[1]) !== normalizeFsPath(workspaceDir)) return false;
    const headOut = execFileSync("git", ["-c", "core.longpaths=true", "rev-parse", "--verify", "HEAD"], execOpts).trim();
    return /^[0-9a-f]{40,64}$/.test(headOut);
  } catch {
    return false;
  }
}

export function parsePorcelainZ(buf: Buffer): { filesChanged: string[]; untrackedFiles: string[] } {
  const tokens = buf.toString("utf8").split("\0");
  const changed = new Set<string>();
  const untracked = new Set<string>();
  for (let i = 0; i < tokens.length; ) {
    const entry = tokens[i++];
    if (!entry || entry.length < 3) continue;
    const status = entry.slice(0, 2);
    const pathA = toPosixPath(entry.slice(3));
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") i++;
    if (!pathA || isInternalWorktreePath(pathA)) continue;
    changed.add(pathA);
    if (status === "??") untracked.add(pathA);
  }
  return { filesChanged: [...changed].sort(), untrackedFiles: [...untracked].sort() };
}

export function countTextFileLines(absPath: string): number {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_LINE_SCAN_BYTES) return 0;
    const buf = readFileSync(absPath);
    if (buf.includes(0x00)) return 0;
    let lines = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) lines++;
    if (buf[buf.length - 1] !== 0x0a) lines++;
    return lines;
  } catch {
    return 0;
  }
}

export function cloneLease(lease: WorktreeLease): WorktreeLease {
  return {
    ...lease,
    ...(lease.upstreamRunIds ? { upstreamRunIds: [...lease.upstreamRunIds] } : {}),
    ...(lease.ownedPaths ? { ownedPaths: [...lease.ownedPaths] } : {}),
    ...(lease.filesChanged ? { filesChanged: [...lease.filesChanged] } : {}),
  };
}

export function leaseToDetachedHandle(lease: WorktreeLease): WorktreeHandle {
  return {
    id: lease.worktreeId || safeRefPart(lease.runId, "wt"),
    nodeUid: lease.stepId,
    dir: lease.worktreePath,
    branchName: "detached",
    baseSnapRef: lease.baseSnapRef || lease.baseHead,
  };
}

export function readPersistedLeaseRegistry(file: string): Record<string, WorktreeLease> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { leases?: Record<string, WorktreeLease> };
    return parsed && typeof parsed.leases === "object" && parsed.leases !== null ? { ...parsed.leases } : {};
  } catch {
    return {};
  }
}

export function writePersistedLeaseRegistry(file: string, leasesMap: Record<string, WorktreeLease>): void {
  if (Object.keys(leasesMap).length === 0) {
    if (existsSync(file)) {
      try { rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    return;
  }
  try {
    writeFileAtomic(file, JSON.stringify({ schemaVersion: 1, leases: leasesMap }, null, 2));
  } catch { /* 持久化注册表仅用于崩溃清理，不阻断主流程 */ }
}

/** Collect real tracked + untracked file diff summary for a single detached worktree path. */
export async function collectWorktreePathDiffSummary(wt: string): Promise<WorktreeDiffSummary | null> {
  if (!existsSync(wt)) return null;
  let statusOut = await runGit(wt, ["status", "--porcelain", "-uall", "-z", "--", ".", ":(exclude).calcite"], { allowFailure: true });
  for (const backoffMs of [100, 250]) {
    if (statusOut.code === 0) break;
    await new Promise((r) => setTimeout(r, backoffMs));
    statusOut = await runGit(wt, ["status", "--porcelain", "-uall", "-z", "--", ".", ":(exclude).calcite"], { allowFailure: true });
  }
  if (statusOut.code !== 0) return null;
  const { filesChanged, untrackedFiles } = parsePorcelainZ(statusOut.stdout);
  const numstatOut = await runGit(wt, ["diff", "--numstat", "-z", "HEAD", "--", ".", ":(exclude).calcite"], { allowFailure: true });
  const trackedStats = numstatOut.code === 0 ? parseNumstatZ(numstatOut.stdout) : { insertions: 0, deletions: 0 };

  let untrackedInsertions = 0;
  const untrackedLines: string[] = [];
  for (const rel of untrackedFiles) {
    const lineCount = countTextFileLines(join(wt, rel));
    untrackedInsertions += lineCount;
    untrackedLines.push(` ${rel} (new) | ${lineCount} ${"+".repeat(Math.min(10, Math.max(1, lineCount)))}`);
  }

  const insertions = trackedStats.insertions + untrackedInsertions;
  const deletions = trackedStats.deletions;
  const hasChanges = filesChanged.length > 0;
  const statOut = await runGitText(wt, ["diff", "--stat", "HEAD", "--", ".", ":(exclude).calcite"], { allowFailure: true });
  const trackedSummary = statOut.code === 0 ? statOut.stdout.trim() : "";

  let summary = "";
  if (hasChanges) {
    const parts = [trackedSummary, untrackedLines.join("\n")].filter(Boolean);
    if (untrackedLines.length > 0 || !trackedSummary) parts.push(formatDiffStatLine(filesChanged.length, insertions, deletions));
    summary = parts.join("\n");
  }
  return { filesChanged, insertions, deletions, summary, hasChanges };
}

export type WorktreeLandMode = "working_tree" | "branch_commit";

export interface WorktreeLandOptions {
  /** `"working_tree"` (default) restores onto main workspace; `"branch_commit"` commits onto `calcite/mission-<orderId>` leaving working tree clean. */
  landMode?: WorktreeLandMode;
  /** Optional custom branch name when `landMode === "branch_commit"`. */
  branchName?: string;
  /** Optional commit message when `landMode === "branch_commit"`. */
  commitMessage?: string;
  /** Explicit user override to permit landing files outside declared `ownedPaths`. */
  forceOverrideOwnedPaths?: boolean;
}

export interface OwnedPathsViolationRecord {
  runId: string;
  orderId: string;
  stepId: string;
  ownedPaths: string[];
  violatingFiles: string[];
}

export interface WorktreeFileUnifiedDiff {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  patch: string;
  truncated: boolean;
}

export interface LeaseUnifiedDiffEntry {
  runId: string;
  orderId: string;
  stepId: string;
  attempt: number;
  ownedPaths?: string[];
  ownedPathsViolations: string[];
  filesChanged: string[];
  insertions: number;
  deletions: number;
  files: WorktreeFileUnifiedDiff[];
}

export interface WorktreeDiffReport {
  orderIds: string[];
  leaseCount: number;
  filesChanged: string[];
  insertions: number;
  deletions: number;
  canLandCleanly: boolean;
  conflicts: WorktreeConflictPreview[];
  ownedPathsViolations: OwnedPathsViolationRecord[];
  leases: LeaseUnifiedDiffEntry[];
  truncated: boolean;
}

const DEFAULT_MAX_PATCH_BYTES = 256 * 1024;
const TERMINAL_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "accepted",
  "cancelled",
  "superseded",
  "completed",
  "failed",
  "stopped",
]);

/** Pre-land defense-in-depth check: verifies every lease's `filesChanged` stays inside its declared `ownedPaths`. */
export function checkLeasesOwnedPaths(
  records: readonly ActiveLeaseRecord[],
  diffByRunId: ReadonlyMap<string, { filesChanged: string[] }>,
): OwnedPathsViolationRecord[] {
  const out: OwnedPathsViolationRecord[] = [];
  for (const rec of records) {
    const ownedPaths = rec.lease.ownedPaths;
    if (!ownedPaths || ownedPaths.length === 0) continue;
    const files = diffByRunId.get(rec.lease.runId)?.filesChanged ?? rec.lease.filesChanged ?? [];
    const violatingFiles = findOwnedPathsViolations(files, ownedPaths);
    if (violatingFiles.length > 0) {
      out.push({
        runId: rec.lease.runId,
        orderId: rec.lease.orderId,
        stepId: rec.lease.stepId,
        ownedPaths: [...ownedPaths],
        violatingFiles,
      });
    }
  }
  return out;
}

function safeBranchSlug(raw: string): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64);
  return cleaned || "order";
}

/**
 * Commit a merged Git tree object onto a clean local branch (`calcite/mission-<orderId>` or custom `branchName`)
 * using pure Git plumbing (`commit-tree` + `update-ref`), leaving the active working tree & HEAD 100% untouched.
 */
export async function commitMergedTreeToBranch(params: {
  workspaceDir: string;
  mergedTree: string;
  primaryOrderId: string;
  branchName?: string;
  commitMessage?: string;
}): Promise<{ branchName: string; commitHash: string; parentCommit: string }> {
  const { workspaceDir, mergedTree, primaryOrderId } = params;
  const branchName = params.branchName?.trim() || `calcite/mission-${safeBranchSlug(primaryOrderId)}`;

  const formatCheck = await runGitText(
    workspaceDir,
    ["check-ref-format", "--branch", branchName],
    { allowFailure: true },
  );
  if (formatCheck.code !== 0) {
    throw new VcsError("unsafe_ref", `非法分支名称：${branchName}`);
  }
  const refName = `refs/heads/${branchName}`;

  const existingBranch = await runGitText(
    workspaceDir,
    ["rev-parse", "--verify", refName],
    { allowFailure: true },
  );
  const headRes = await runGitText(workspaceDir, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
  if (headRes.code !== 0 || !/^[0-9a-f]{40,64}$/.test(headRes.stdout.trim())) {
    throw new VcsError("git_failed", "无法解析主仓库 HEAD 提交以创建分支提交");
  }
  const parentCommit =
    existingBranch.code === 0 && /^[0-9a-f]{40,64}$/.test(existingBranch.stdout.trim())
      ? existingBranch.stdout.trim()
      : headRes.stdout.trim();

  const message =
    params.commitMessage?.trim() ||
    `calcite: land mission ${primaryOrderId}`;

  const commitOut = await runGitText(
    workspaceDir,
    [
      "-c", "user.name=Calcite Governance",
      "-c", "user.email=calcite@local",
      "commit-tree",
      mergedTree,
      "-p",
      parentCommit,
      "-m",
      message,
    ],
    { allowFailure: true },
  );
  const commitHash = commitOut.stdout.trim();
  if (commitOut.code !== 0 || !/^[0-9a-f]{40,64}$/.test(commitHash)) {
    throw new VcsError(
      "git_failed",
      `git commit-tree 失败：${commitOut.stderr.trim() || commitOut.stdout.trim()}`,
    );
  }

  const upd = await runGitText(workspaceDir, ["update-ref", refName, commitHash], { allowFailure: true });
  if (upd.code !== 0) {
    throw new VcsError("git_failed", `git update-ref 失败：${upd.stderr.trim()}`);
  }

  return { branchName, commitHash, parentCommit };
}

/** Collect per-file unified diff hunks for a single active worktree lease against its base snapshot tree. */
export async function collectLeaseUnifiedFiles(params: {
  workspaceDir: string;
  vcs: GitShadowVcs;
  rec: ActiveLeaseRecord;
  remainingBytes: { value: number };
}): Promise<{ files: WorktreeFileUnifiedDiff[]; truncated: boolean }> {
  const { workspaceDir, vcs, rec, remainingBytes } = params;
  const { lease } = rec;
  if (!existsSync(lease.worktreePath)) return { files: [], truncated: false };

  const leaseTree = await vcs.captureTree(lease.worktreePath);
  const baseRef = lease.baseSnapRef || lease.baseHead;
  const statusOut = await runGitText(
    workspaceDir,
    ["diff", "--name-status", "-z", baseRef, leaseTree],
    { allowFailure: true },
  );
  if (statusOut.code !== 0) return { files: [], truncated: false };

  const tokens = statusOut.stdout.split("\0");
  const changedEntries: Array<{ path: string; status: WorktreeFileUnifiedDiff["status"] }> = [];
  for (let i = 0; i < tokens.length; ) {
    const code = tokens[i++];
    if (!code) continue;
    const kindChar = code[0] ?? "M";
    let relPath = tokens[i++] ?? "";
    if (kindChar === "R" || kindChar === "C") {
      relPath = tokens[i++] ?? relPath;
    }
    const norm = toPosixPath(relPath);
    if (!norm || isInternalWorktreePath(norm)) continue;
    const status: WorktreeFileUnifiedDiff["status"] =
      kindChar === "A" ? "added"
      : kindChar === "D" ? "deleted"
      : kindChar === "R" ? "renamed"
      : "modified";
    changedEntries.push({ path: norm, status });
  }

  const files: WorktreeFileUnifiedDiff[] = [];
  let truncated = false;

  for (const item of changedEntries) {
    if (remainingBytes.value <= 0) {
      truncated = true;
      files.push({ path: item.path, status: item.status, patch: "", truncated: true });
      continue;
    }
    const diffOut = await runGitText(
      workspaceDir,
      ["diff", "--no-color", "--unified=3", baseRef, leaseTree, "--", item.path],
      { allowFailure: true },
    );
    let patch = diffOut.code === 0 ? diffOut.stdout : "";
    let fileTruncated = false;
    const patchBytes = Buffer.byteLength(patch, "utf8");
    if (patchBytes > remainingBytes.value) {
      patch = Buffer.from(patch, "utf8").subarray(0, Math.max(0, remainingBytes.value)).toString("utf8") + "\n...[truncated]";
      remainingBytes.value = 0;
      fileTruncated = true;
      truncated = true;
    } else {
      remainingBytes.value -= patchBytes;
    }
    files.push({ path: item.path, status: item.status, patch, truncated: fileTruncated });
  }

  return { files, truncated };
}

/** Assemble full unified diff + live conflict matrix + ownedPaths violations report for an order/lease set. */
export async function buildWorktreeDiffReport(params: {
  workspaceDir: string;
  vcs: GitShadowVcs;
  records: readonly ActiveLeaseRecord[];
  summary: OrderWorktreeDiffSummary;
  maxPatchBytes?: number;
}): Promise<WorktreeDiffReport> {
  const { workspaceDir, vcs, records, summary } = params;
  const budget = {
    value: Math.max(1024, Math.floor(params.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES)),
  };
  const breakdownByRun = new Map(summary.leases.map((l) => [l.runId, l]));
  const diffMap = new Map<string, { filesChanged: string[] }>();
  for (const l of summary.leases) diffMap.set(l.runId, { filesChanged: l.filesChanged });
  const ownedPathsViolations = checkLeasesOwnedPaths(records, diffMap);
  const violationsByRun = new Map(ownedPathsViolations.map((v) => [v.runId, v.violatingFiles]));

  const leases: LeaseUnifiedDiffEntry[] = [];
  let truncated = false;
  for (const rec of records) {
    const b = breakdownByRun.get(rec.lease.runId);
    const unified = await collectLeaseUnifiedFiles({
      workspaceDir,
      vcs,
      rec,
      remainingBytes: budget,
    });
    if (unified.truncated) truncated = true;
    leases.push({
      runId: rec.lease.runId,
      orderId: rec.lease.orderId,
      stepId: rec.lease.stepId,
      attempt: rec.lease.attempt,
      ...(rec.lease.ownedPaths?.length ? { ownedPaths: [...rec.lease.ownedPaths] } : {}),
      ownedPathsViolations: violationsByRun.get(rec.lease.runId) ?? [],
      filesChanged: b ? [...b.filesChanged] : [...(rec.lease.filesChanged ?? [])],
      insertions: b?.insertions ?? rec.lease.insertions ?? 0,
      deletions: b?.deletions ?? rec.lease.deletions ?? 0,
      files: unified.files,
    });
  }

  return {
    orderIds: summary.orderIds,
    leaseCount: leases.length,
    filesChanged: summary.filesChanged,
    insertions: summary.insertions,
    deletions: summary.deletions,
    canLandCleanly: summary.canLandCleanly && ownedPathsViolations.length === 0,
    conflicts: summary.conflicts,
    ownedPathsViolations,
    leases,
    truncated,
  };
}

/**
 * Scan `.calcite/governance/v1/<hash>/commits.jsonl` journals on disk to discover which orderIds
 * are still active/non-terminal across a daemon restart (zero dependency on opening stores).
 * Returns `null` when no governance journal directory exists on disk.
 */
export function discoverActiveGovernanceOrderIds(workspaceDir: string): Set<string> | null {
  const govRoot = join(workspaceDir, ".calcite", "governance", "v1");
  if (!existsSync(govRoot)) return null;
  let dirs: string[];
  try {
    dirs = readdirSync(govRoot);
  } catch {
    return null;
  }
  const latestStatus = new Map<string, string>();
  let foundAnyJournal = false;
  for (const entry of dirs) {
    const journalPath = join(govRoot, entry, "commits.jsonl");
    if (!existsSync(journalPath)) continue;
    try {
      if (!statSync(journalPath).isFile()) continue;
      foundAnyJournal = true;
      const lines = readFileSync(journalPath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        const change = (parsed as { change?: { writes?: Array<{ order?: { id?: string; status?: string } }> } })?.change;
        if (!Array.isArray(change?.writes)) continue;
        for (const w of change.writes) {
          const id = w?.order?.id;
          const st = w?.order?.status;
          if (typeof id === "string" && typeof st === "string") {
            latestStatus.set(id, st);
          }
        }
      }
    } catch {
      /* tolerate partial/corrupt journal during best-effort boot scan */
    }
  }
  if (!foundAnyJournal) return null;
  const active = new Set<string>();
  for (const [id, st] of latestStatus) {
    if (!TERMINAL_ORDER_STATUSES.has(st)) active.add(id);
  }
  return active;
}
