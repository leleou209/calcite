/**
 * U05 shared page props and run/version localization helpers.
 * Extracted from legacy `components/Pages.tsx` (Stage 4C).
 */
import type { DaemonTransport } from "../../api/transport.ts";
import type { ProjectListResult } from "../../api/transport.ts";
import type { InteractionStore } from "../../store/interaction-store.ts";
import type { ServerTruthState } from "../../store/server-truth.ts";
import type { LocaleId } from "../../lib/i18n.ts";
import {
  formatAssurance,
  formatDuration,
  formatFileStatus,
  formatNodeRoundArtifact,
  formatPrefabCategory,
  formatRoundLabel,
  formatRunDisplayName,
  formatRunStatus,
  formatToolName,
  formatVerdict,
  formatVersionMessage,
  inferRunKind,
  RUN_KIND_META,
} from "../../lib/ui-labels.ts";
import type { RunKind, RunSummary, RunView } from "../../types.ts";

export type RunKindFilter = "all" | RunKind;

export const RUN_KIND_FILTERS: Array<{ id: RunKindFilter; label: string; labelEn: string }> = [
  { id: "all", label: "全部", labelEn: "All" },
  { id: "production", label: RUN_KIND_META.production.label, labelEn: "Production" },
  { id: "trial", label: RUN_KIND_META.trial.label, labelEn: "Trial Run" },
  { id: "chamber_test", label: RUN_KIND_META.chamber_test.label, labelEn: "Chamber Test" },
];

const RUN_KIND_EN: Readonly<Record<RunKind, string>> = {
  production: "Production",
  trial: "Trial Run",
  chamber_test: "Chamber Test",
};

const RUN_STATUS_EN: Readonly<Record<string, string>> = {
  idle: "Idle",
  ready: "Ready",
  pending: "Pending",
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  waiting_human: "Awaiting Approval",
  paused: "Paused",
  interrupted: "Interrupted",
  completed: "Completed",
  complete: "Completed",
  done: "Completed",
  succeeded: "Completed",
  failed: "Failed",
  error: "Error",
  cancelled: "Cancelled",
  canceled: "Cancelled",
  aborted: "Aborted",
  skipped: "Skipped",
  rejected: "Rejected",
  cached: "Cached",
  fresh: "Fresh",
  stale: "Stale",
  pinned: "Pinned",
};

const VERDICT_EN: Readonly<Record<string, string>> = {
  pass: "Pass",
  reject: "Reject",
  error: "Error",
};

const ASSURANCE_EN: Readonly<Record<string, string>> = {
  attested: "Attested",
  correlated: "Correlated",
  recorded: "Recorded",
};

const FILE_STATUS_EN: Readonly<Record<string, string>> = {
  modified: "Modified",
  added: "Added",
  deleted: "Deleted",
  renamed: "Renamed",
};

const TOOL_LABELS_EN: Readonly<Record<string, string>> = {
  read: "Read File",
  read_file: "Read File",
  write: "Write File",
  write_file: "Write File",
  edit: "Edit File",
  edit_file: "Edit File",
  bash: "Run Command",
  run_command: "Run Command",
  grep: "Search Files",
  search_files: "Search Files",
  find: "Find Files",
  ls: "List Directory",
  list_dir: "List Directory",
  ask_human: "Ask Human",
  judge_decision: "Submit Verdict",
  submit_plan: "Submit Plan",
  submit_spec: "Submit Spec",
  office_parse: "Parse Document",
  web_search: "Web Search",
  fetch_url: "Fetch Web Page",
};

const PREFAB_CATEGORY_EN: Readonly<Record<string, string>> = {
  boundary: "Inputs & Outputs",
  agent: "AI Agent",
  judge: "Review & Routing",
  control: "Flow Control",
  custom: "Custom",
  management: "Management",
  inputs: "Inputs & Media",
  knowledge: "Docs & Knowledge",
  triggers: "Sensors & Triggers",
  agents: "AI Agents",
  judges: "Review & Routing",
  scripts: "Scripts & Tools",
  outputs: "Preview & Delivery",
};

export function localizeRunKind(kind: RunKind, locale: LocaleId): string {
  return locale === "en-US" ? RUN_KIND_EN[kind] : RUN_KIND_META[kind].label;
}

export function localizeRunStatus(status: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatRunStatus(status);
  if (!status) return "Idle";
  return RUN_STATUS_EN[status.trim().toLowerCase()] ?? status;
}

export function localizeDuration(ms: number | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatDuration(ms);
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function localizeVerdict(verdict: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatVerdict(verdict);
  if (!verdict) return "—";
  return VERDICT_EN[verdict.trim().toLowerCase()] ?? verdict;
}

export function localizeAssurance(assurance: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatAssurance(assurance);
  if (!assurance) return "Recorded";
  return ASSURANCE_EN[assurance.trim().toLowerCase()] ?? assurance;
}

export function localizeFileStatus(status: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatFileStatus(status);
  if (!status) return "Modified";
  return FILE_STATUS_EN[status.trim().toLowerCase()] ?? status;
}

export function localizeToolName(toolName: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatToolName(toolName);
  if (!toolName) return "Tool Call";
  const key = toolName.trim();
  return TOOL_LABELS_EN[key] ?? TOOL_LABELS_EN[key.toLowerCase()] ?? key;
}

export function localizePrefabCategory(category: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatPrefabCategory(category);
  if (!category) return "Custom";
  return PREFAB_CATEGORY_EN[category.trim().toLowerCase()] ?? category;
}

export function localizeVersionMessage(message: string | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatVersionMessage(message);
  if (!message) return "—";
  const trimmed = message.trim();
  if (!trimmed) return "—";
  if (trimmed === "create_graph" || trimmed === "初始化创建产线") return "Initial graph snapshot";
  const restoreMatch = /^(?:restore(?:\s+to)?\s+v?|恢复(?:到|自)\s*v?)(\d+)$/i.exec(trimmed);
  if (restoreMatch) return `Restored from v${restoreMatch[1]}`;
  return trimmed;
}

export function localizeRoundLabel(
  round: number | undefined | null,
  locale: LocaleId,
  opts?: { withProduct?: boolean },
): string {
  if (locale !== "en-US") return formatRoundLabel(round, opts);
  if (typeof round !== "number" || !Number.isFinite(round) || round <= 0) return "No output yet";
  return opts?.withProduct ? `Round ${round} output` : `Round ${round}`;
}

export function localizeNodeRoundArtifact(nodeName: string, round: number | undefined | null, locale: LocaleId): string {
  if (locale !== "en-US") return formatNodeRoundArtifact(nodeName, round);
  const cleanName = nodeName.trim() || "Step";
  if (typeof round === "number" && Number.isFinite(round) && round > 0) {
    return `${cleanName} · Round ${round}`;
  }
  return `${cleanName} · Output`;
}

export function localizeRunText(text: string | undefined | null, locale: LocaleId): string {
  if (!text) return "";
  if (locale !== "en-US") return text;
  return text
    .replace(/[［\[]\s*项目环境说明\s*[·•]\s*environment\.md\s*[］\]]/g, "[Project Environment · environment.md]")
    .replace(/项目环境说明/g, "Project Environment")
    .replace(/项目错题本/g, "Project Mistake Book");
}

export function localizeRunDisplayName(
  runNumber: number,
  locale: LocaleId,
  opts?: { goal?: string; status?: string; updatedAt?: number },
): string {
  if (locale !== "en-US") return formatRunDisplayName(runNumber, opts);
  const head = opts?.status
    ? `Run #${Math.max(1, runNumber)} (${localizeRunStatus(opts.status, locale)})`
    : `Run #${Math.max(1, runNumber)}`;
  const goal = localizeRunText(opts?.goal, locale).trim();
  if (goal) {
    const shortGoal = goal.length > 26 ? `${goal.slice(0, 26)}…` : goal;
    return `${head} · ${shortGoal}`;
  }
  return head;
}

export function localizeBranchName(name: string, id: string, locale: LocaleId): string {
  if (locale === "en-US" && id === "main" && name === "主线") return "main";
  return name;
}

export function sortRunSummariesDesc(list: readonly RunSummary[]): RunSummary[] {
  return [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function countRunsByKind(list: readonly RunSummary[]): Record<RunKindFilter, number> {
  const counts: Record<RunKindFilter, number> = {
    all: list.length,
    production: 0,
    trial: 0,
    chamber_test: 0,
  };
  for (const run of list) {
    counts[inferRunKind(run)] += 1;
  }
  return counts;
}

export interface PageProps {
  transport: DaemonTransport;
  server: ServerTruthState;
  interactionStore: InteractionStore;
  onRefresh: () => Promise<void>;
  onRefreshGraphs?: () => Promise<void> | void;
  onGraphChange?: (graphId: string) => void;
  onGraphDeleted?: (deletedGraphId: string) => Promise<void>;
  onBranchChange?: (branchId: string) => void;
  onSaveSnapshot?: () => void;
  hasDraftChanges?: boolean;
  savingSnapshot?: boolean;
  onSubpage?: (subpage: string) => void;
  onRunStarted?: (run: RunView) => void;
  onResumeRun?: (runId: string) => Promise<void>;
  /** W6-6：真实项目工作区（App 并行拉取 project.list，不支持时回退 system.info）。 */
  project?: ProjectListResult | null;
  onOpenProject?: (tab?: "workspace" | "environment") => void;
  onOpenGuide?: () => void;
}
