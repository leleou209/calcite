/**
 * Wave B (UX-2) · Pure filtering, status bucketing, and 2-run compare helpers for RunHistoryTab.
 */
import type { RunSummary } from "../../types.ts";
import { inferRunKind } from "../../lib/ui-labels.ts";
import type { RunKindFilter } from "./run-labels.ts";

export type RunStatusFilter = "all" | "running" | "paused" | "failed" | "succeeded";

export interface RunStatusFilterOption {
  readonly id: RunStatusFilter;
  readonly label: string;
  readonly labelEn: string;
}

export const RUN_STATUS_FILTERS: readonly RunStatusFilterOption[] = [
  { id: "all", label: "全部状态", labelEn: "All Status" },
  { id: "running", label: "运行中", labelEn: "Running" },
  { id: "paused", label: "已暂停", labelEn: "Paused" },
  { id: "failed", label: "失败 / 终止", labelEn: "Failed" },
  { id: "succeeded", label: "已完成", labelEn: "Succeeded" },
];

/** Map any backend RunStatus string into one of the 4 UI filter buckets. */
export function normalizeRunStatusBucket(
  status: string | undefined | null,
): Exclude<RunStatusFilter, "all"> {
  const key = (status ?? "").trim().toLowerCase();
  if (
    key === "running" ||
    key === "waiting" ||
    key === "pending" ||
    key === "queued" ||
    key === "sustained"
  ) {
    return "running";
  }
  if (key === "paused" || key === "waiting_human" || key === "interrupted") {
    return "paused";
  }
  if (
    key === "failed" ||
    key === "error" ||
    key === "blocked" ||
    key === "rejected" ||
    key === "cancelled" ||
    key === "canceled" ||
    key === "aborted"
  ) {
    return "failed";
  }
  return "succeeded";
}

export function countRunsByStatus(
  runs: readonly RunSummary[],
): Record<RunStatusFilter, number> {
  const counts: Record<RunStatusFilter, number> = {
    all: runs.length,
    running: 0,
    paused: 0,
    failed: 0,
    succeeded: 0,
  };
  for (const run of runs) {
    counts[normalizeRunStatusBucket(run.status)] += 1;
  }
  return counts;
}

export interface FilterRunHistoryOptions {
  kindFilter: RunKindFilter;
  statusFilter: RunStatusFilter;
  query: string;
  graphNameMap?: ReadonlyMap<string, string>;
}

/**
 * Filter runs by run-kind chip, status chip, and case-insensitive keyword search
 * across goal, pipeline name, graphId, runId, and status.
 */
export function filterRunHistory(
  runs: readonly RunSummary[],
  opts: FilterRunHistoryOptions,
): RunSummary[] {
  const q = opts.query.trim().toLowerCase();
  return runs.filter((run) => {
    if (opts.kindFilter !== "all" && inferRunKind(run) !== opts.kindFilter) {
      return false;
    }
    if (
      opts.statusFilter !== "all" &&
      normalizeRunStatusBucket(run.status) !== opts.statusFilter
    ) {
      return false;
    }
    if (!q) return true;
    const pipelineName = run.graphId ? (opts.graphNameMap?.get(run.graphId) ?? "") : "";
    const haystack = [
      run.goal ?? "",
      pipelineName,
      run.graphId ?? "",
      run.runId ?? "",
      run.status ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * Toggle a runId inside the max-2 compare selection pair.
 * Selecting a 3rd run rotates out the oldest selection so comparison stays 2-click effortless.
 */
export function toggleCompareRunId(
  selected: readonly string[],
  runId: string,
): string[] {
  if (selected.includes(runId)) {
    return selected.filter((id) => id !== runId);
  }
  if (selected.length < 2) {
    return [...selected, runId];
  }
  return [selected[1]!, runId];
}
