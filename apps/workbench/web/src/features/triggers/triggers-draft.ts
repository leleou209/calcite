/**
 * U11 · TriggersHubPage 表单草稿类型与转换纯函数。
 */
import type { DaemonTransport } from "../../api/transport.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import type {
  FileWatchEventType,
  GraphSummary,
  ScheduleMode,
  TriggerConcurrencyPolicy,
  TriggerFailurePolicy,
  TriggerKind,
  TriggerTarget,
  WebhookAuthMode,
  WebhookResponseMode,
  WorkspaceTriggerItem,
} from "../../types.ts";

export interface TriggersHubInitialFocus {
  selectedId?: string;
  createForUnit?: { unitType: "graph" | "assistant"; unitId: string };
  nonce: number;
}

export interface TriggersHubPageProps {
  transport: DaemonTransport;
  graphs: GraphSummary[];
  activeGraphId: string | null;
  initialFocus?: TriggersHubInitialFocus | null;
  onLocateCanvasTrigger: (graphId: string, nodeUid: string) => void;
  onOpenGraphRun?: (graphId: string, runId: string) => void;
  onOpenAssistantThread?: (graphId: string, threadId: string) => void;
}

export interface EditorDraft {
  mode: "create" | "edit";
  id?: string;
  source: "standalone" | "canvas_node";
  name: string;
  description: string;
  kind: TriggerKind;
  enabled: boolean;
  // Schedule
  scheduleMode: "cron" | "interval" | "once";
  cron: string;
  intervalSec: number;
  onceAtIso: string;
  timezone: string;
  misfirePolicy: "skip" | "run_once" | "catch_up_latest";
  // File watch
  watchRoot: "workspace" | "mount";
  mountAlias: string;
  subpath: string;
  includeGlobs: string;
  excludeGlobs: string;
  watchEvents: FileWatchEventType[];
  debounceMs: number;
  cooldownMs: number;
  // Webhook
  authMode: WebhookAuthMode;
  secretHeader: string;
  allowedMethods: Array<"POST" | "PUT">;
  maxBodyBytes: number;
  rateLimitPerMin: number;
  responseMode: WebhookResponseMode;
  syncTimeoutMs: number;
  responseNodeUid: string;
  responseBlackboardKey: string;
  // Target
  targetKind: TriggerTarget["kind"];
  targetGraphId: string;
  targetBranchId: string;
  targetRunMode: "from_trigger" | "full" | "dirty_only";
  targetGoalTemplate: string;
  targetPromptTemplate: string;
  targetPermissionTier: "readonly" | "copilot" | "autonomous";
  targetNewThreadEachRun: boolean;
  targetObjectiveTemplate: string;
  targetGovMode: "proposal" | "bounded";
  targetHumanFinalReview: boolean;
  // Policy
  concurrencyPolicy: TriggerConcurrencyPolicy;
  maxQueueDepth: number;
  onFailure: TriggerFailurePolicy;
  payloadTemplate: string;
}

export const TIMEZONE_OPTIONS = [
  { value: "local", label: "本机默认时区 (Local)" },
  { value: "Asia/Shanghai", label: "Asia/Shanghai (UTC+8)" },
  { value: "UTC", label: "UTC (UTC+0)" },
  { value: "Asia/Tokyo", label: "Asia/Tokyo (UTC+9)" },
  { value: "America/New_York", label: "America/New_York" },
  { value: "Europe/London", label: "Europe/London" },
];

export function getTimezoneOptions(locale: LocaleId): Array<{ value: string; label: string }> {
  return TIMEZONE_OPTIONS.map((opt) =>
    opt.value === "local"
      ? { value: "local", label: pickLocale(locale, "本机默认时区 (Local)", "System Default Timezone (Local)") }
      : opt,
  );
}

export function makeCreateDraft(
  graphs: GraphSummary[],
  activeGraphId: string | null,
  unit?: { unitType: "graph" | "assistant"; unitId: string },
): EditorDraft {
  const defaultGraphId =
    (unit?.unitType === "graph" ? unit.unitId : undefined) || activeGraphId || graphs[0]?.graphId || "";
  const isAssistant = unit?.unitType === "assistant" || (!defaultGraphId && unit === undefined);
  return {
    mode: "create",
    source: "standalone",
    name: "",
    description: "",
    kind: "schedule",
    enabled: true,
    scheduleMode: "cron",
    cron: "0 9 * * *",
    intervalSec: 300,
    onceAtIso: new Date(Date.now() + 3_600_000).toISOString().slice(0, 16) + ":00Z",
    timezone: "local",
    misfirePolicy: "skip",
    watchRoot: "workspace",
    mountAlias: "",
    subpath: "",
    includeGlobs: "**/*",
    excludeGlobs: "",
    watchEvents: ["create", "modify"],
    debounceMs: 1200,
    cooldownMs: 3000,
    authMode: "bearer",
    secretHeader: "",
    allowedMethods: ["POST"],
    maxBodyBytes: 262_144,
    rateLimitPerMin: 30,
    responseMode: "async_202",
    syncTimeoutMs: 60_000,
    responseNodeUid: "",
    responseBlackboardKey: "",
    targetKind: isAssistant ? "assistant_message" : "graph_run",
    targetGraphId: defaultGraphId,
    targetBranchId: "main",
    targetRunMode: "full",
    targetGoalTemplate: "",
    targetPromptTemplate: "请汇总本次触发事件并给出下一步建议：\n{{trigger.payload}}",
    targetPermissionTier: "copilot",
    targetNewThreadEachRun: false,
    targetObjectiveTemplate: "根据触发事件自动组织交付：{{trigger.payload}}",
    targetGovMode: "proposal",
    targetHumanFinalReview: true,
    concurrencyPolicy: "skip",
    maxQueueDepth: 5,
    onFailure: "notify",
    payloadTemplate: "",
  };
}

export function draftFromItem(item: WorkspaceTriggerItem, fallbackGraphId: string): EditorDraft {
  const t = item.target;
  return {
    mode: "edit",
    id: item.id,
    source: item.source,
    name: item.name,
    description: item.description ?? "",
    kind: item.kind,
    enabled: item.enabled,
    scheduleMode: item.schedule?.mode ?? "cron",
    cron: item.schedule?.cron ?? "0 9 * * *",
    intervalSec: item.schedule?.intervalSec ?? 300,
    onceAtIso: item.schedule?.onceAtIso ?? "",
    timezone: item.schedule?.timezone ?? "local",
    misfirePolicy: item.schedule?.misfirePolicy ?? "skip",
    watchRoot: item.fileWatch?.watchRoot ?? "workspace",
    mountAlias: item.fileWatch?.mountAlias ?? "",
    subpath: item.fileWatch?.subpath ?? "",
    includeGlobs: (item.fileWatch?.includeGlobs ?? ["**/*"]).join(", "),
    excludeGlobs: (item.fileWatch?.excludeGlobs ?? []).join(", "),
    watchEvents: item.fileWatch?.events ?? ["create", "modify"],
    debounceMs: item.fileWatch?.debounceMs ?? 1200,
    cooldownMs: item.fileWatch?.cooldownMs ?? 3000,
    authMode: item.webhook?.authMode ?? "bearer",
    secretHeader: item.webhook?.secretHeader ?? "",
    allowedMethods: item.webhook?.allowedMethods ?? ["POST"],
    maxBodyBytes: item.webhook?.maxBodyBytes ?? 262_144,
    rateLimitPerMin: item.webhook?.rateLimitPerMin ?? 30,
    responseMode: item.webhook?.responseMode ?? "async_202",
    syncTimeoutMs: item.webhook?.syncTimeoutMs ?? 60_000,
    responseNodeUid: item.webhook?.responseNodeUid ?? "",
    responseBlackboardKey: item.webhook?.responseBlackboardKey ?? "",
    targetKind: t.kind,
    targetGraphId: (t.kind === "graph_run" ? t.graphId : t.graphId) || item.graphId || fallbackGraphId,
    targetBranchId: (t.kind === "graph_run" || t.kind === "governance_start" ? t.branchId : undefined) || "main",
    targetRunMode: t.kind === "graph_run" ? (t.runMode ?? "full") : "full",
    targetGoalTemplate: t.kind === "graph_run" ? (t.goalTemplate ?? "") : "",
    targetPromptTemplate: t.kind === "assistant_message" ? t.promptTemplate : "请处理触发载荷：\n{{trigger.payload}}",
    targetPermissionTier: t.kind === "assistant_message" ? (t.permissionTier ?? "copilot") : "copilot",
    targetNewThreadEachRun: t.kind === "assistant_message" ? Boolean(t.newThreadEachRun) : false,
    targetObjectiveTemplate:
      t.kind === "governance_start" ? t.objectiveTemplate : "根据触发事件组织交付：{{trigger.payload}}",
    targetGovMode: t.kind === "governance_start" ? (t.mode ?? "proposal") : "proposal",
    targetHumanFinalReview: t.kind === "governance_start" ? (t.humanFinalReview ?? true) : true,
    concurrencyPolicy: item.concurrencyPolicy ?? "skip",
    maxQueueDepth: item.maxQueueDepth ?? 5,
    onFailure: item.onFailure ?? "notify",
    payloadTemplate: item.payloadTemplate ?? "",
  };
}

