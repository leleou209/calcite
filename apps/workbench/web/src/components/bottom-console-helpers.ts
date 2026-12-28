/**
 * Wave B · Extracted formatting constants & helpers for `BottomConsole.tsx`
 * (keeps `BottomConsole.tsx` well under the 800-line `[AG-13d]` maintainability cap).
 */
import type { CSSProperties } from "react";
import { formatRoundLabel, formatRunStatus } from "../lib/ui-labels.ts";
import type { LocaleId } from "../lib/i18n.ts";
import type { StatusBadgeTone } from "../ui-kit/index.ts";

export type ConsoleTab = "vars" | "live" | "waterfall" | "history" | "artifacts" | "diff" | "approvals" | "terminal" | "problems";
export type RunRoomConsoleTab = "history" | "artifacts" | "diff" | "approvals";
export type IdeConsoleTab = "terminal" | "problems";

export const CHAMBER_BUS_UIDS = new Set(["__chamber_in__", "__chamber_out__"]);

export function isChamberBusNode(uid: string): boolean {
  return CHAMBER_BUS_UIDS.has(uid);
}

export const ERROR_CALLOUT_STYLE: CSSProperties = {
  background: "color-mix(in srgb, #EF4444 12%, var(--surface-1))",
  border: "1px solid color-mix(in srgb, #EF4444 42%, var(--border))",
  borderLeft: "3px solid #EF4444",
  color: "var(--text-1)",
  borderRadius: 6,
  padding: "6px 8px",
  fontSize: 11,
  lineHeight: 1.45,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  fontFamily: "var(--mono, monospace)",
};

export const TAB_LABEL: Record<ConsoleTab, { zh: string; en: string }> = {
  vars: { zh: "步骤输出", en: "Step Outputs" },
  live: { zh: "实时过程", en: "Live Stream" },
  waterfall: { zh: "耗时与费用", en: "Timing & Cost" },
  history: { zh: "运行记录", en: "Run History" },
  artifacts: { zh: "产物与证据", en: "Artifacts" },
  diff: { zh: "运行对比", en: "Run Diff" },
  approvals: { zh: "人工审批", en: "Approvals" },
  terminal: { zh: "终端", en: "Terminal" },
  problems: { zh: "问题", en: "Problems" },
};

export const CORE_TABS: readonly ConsoleTab[] = ["vars", "live", "waterfall"];
export const RUNROOM_TABS: readonly RunRoomConsoleTab[] = ["history", "artifacts", "diff", "approvals"];
export const IDE_TABS: readonly IdeConsoleTab[] = ["terminal", "problems"];

const RUN_STATUS_EN: Readonly<Record<string, string>> = {
  idle: "Idle", ready: "Ready", pending: "Pending", queued: "Queued", running: "Running",
  waiting: "Waiting", waiting_human: "Awaiting Approval", paused: "Paused",
  blocked: "Blocked", interrupted: "Interrupted",
  completed: "Completed", complete: "Completed", done: "Completed", succeeded: "Completed",
  failed: "Failed", error: "Error", cancelled: "Cancelled", canceled: "Cancelled",
  aborted: "Aborted", skipped: "Skipped", rejected: "Rejected",
  cached: "Cached", fresh: "Fresh", stale: "Stale", pinned: "Pinned",
};

export function runStatusBadgeTone(statusKey: string): StatusBadgeTone {
  if (statusKey === "running" || statusKey === "paused") return "info";
  if (statusKey === "waiting" || statusKey === "waiting_human" || statusKey === "interrupted") return "warning";
  if (statusKey === "completed" || statusKey === "complete" || statusKey === "done" || statusKey === "succeeded") return "success";
  if (statusKey === "failed" || statusKey === "error" || statusKey === "blocked" || statusKey === "rejected") return "danger";
  return "neutral";
}

export function localizeRunStatus(status: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatRunStatus(status);
  return status ? (RUN_STATUS_EN[status.trim().toLowerCase()] ?? status) : "Idle";
}

export { localizeDuration } from "../features/runs/run-labels.ts";

export function localizeRound(round: number | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatRoundLabel(round, { withProduct: true });
  return typeof round === "number" && Number.isFinite(round) && round > 0 ? `Round ${round} output` : "No output yet";
}

export function valueText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}
