/**
 * U11 · 触发器配置规范化、校验与模板渲染纯函数。
 */
import {
  assertSafeRelativePath,
  ResourceNotFoundError,
  type FileWatchTriggerConfig,
  type ScheduleTriggerConfig,
  type TriggerKind,
  type TriggerRuntimeState,
  type TriggerTarget,
  type WebhookTriggerConfig,
} from "@calcite/contract";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import { normalizeTimezone, previewSchedule } from "./cron.ts";

export const DEFAULT_MISFIRE_GRACE_MS = 86_400_000;

export function defaultRuntimeState(enabled: boolean): TriggerRuntimeState {
  return {
    status: enabled ? "armed" : "paused",
    activeFireCount: 0,
    queuedCount: 0,
    totalFireCount: 0,
    consecutiveFailures: 0,
  };
}

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key]! : "",
  );
}

export function validateTriggerConfig(
  kind: TriggerKind,
  nowMs: number,
  minIntervalSec: number | undefined,
  schedule?: ScheduleTriggerConfig,
  fileWatch?: FileWatchTriggerConfig,
  webhook?: WebhookTriggerConfig,
): void {
  if (kind === "schedule") {
    if (!schedule) {
      throw new RpcInvalidArgumentError(
        '定时触发器必须提供 schedule 配置，例如：{ schedule: { mode: "cron", cron: "*/30 * * * *", timezone: "Asia/Shanghai" } } 或 { schedule: { mode: "interval", intervalSec: 300 } }',
      );
    }
    const preview = previewSchedule(schedule, 1, nowMs, { minIntervalSec });
    if (!preview.valid) {
      throw new RpcInvalidArgumentError(`定时配置无效：${preview.error ?? "请检查表达式"}`);
    }
    return;
  }
  if (kind === "file_watch") {
    if (!fileWatch) {
      throw new RpcInvalidArgumentError(
        '文件监听触发器必须提供 fileWatch 配置，例如：{ fileWatch: { watchRoot: "workspace", subpath: "src", patterns: ["**/*.ts"] } }',
      );
    }
    if (fileWatch.watchRoot !== "workspace" && fileWatch.watchRoot !== "mount") {
      throw new RpcInvalidArgumentError("watchRoot 必须为 workspace 或 mount");
    }
    if (fileWatch.watchRoot === "mount" && !fileWatch.mountAlias?.trim()) {
      throw new RpcInvalidArgumentError("选择外部挂载目录时必须指定 mountAlias");
    }
    if (fileWatch.subpath?.trim()) {
      try {
        assertSafeRelativePath(fileWatch.subpath.trim(), "subpath");
      } catch (err) {
        throw new RpcInvalidArgumentError(
          `监听子路径非法（禁止路径穿越）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return;
  }
  if (kind === "webhook") {
    if (webhook && !["bearer", "hmac_sha256", "header_token"].includes(webhook.authMode)) {
      throw new RpcInvalidArgumentError("Webhook 鉴权模式必须为 bearer / hmac_sha256 / header_token");
    }
    if (
      webhook?.responseMode !== undefined &&
      !["async_202", "sync_json", "sse_stream"].includes(webhook.responseMode)
    ) {
      throw new RpcInvalidArgumentError("Webhook 响应模式必须为 async_202 / sync_json / sse_stream");
    }
    return;
  }
  throw new RpcInvalidArgumentError(`不支持的触发器类型：${String(kind)}`);
}

export function validateTarget(
  target: TriggerTarget,
  hasGraph: (graphId: string) => boolean,
): void {
  if (!target || typeof target !== "object") {
    throw new RpcInvalidArgumentError("必须指定触发动作目标 target");
  }
  if (target.kind === "graph_run") {
    if (!target.graphId?.trim()) throw new RpcInvalidArgumentError("图包运行目标必须指定 graphId");
    if (!hasGraph(target.graphId.trim())) {
      throw new ResourceNotFoundError("graph", target.graphId.trim());
    }
    return;
  }
  if (target.kind === "assistant_message") {
    if (!target.promptTemplate?.trim()) {
      throw new RpcInvalidArgumentError("AI 助手触发目标必须填写消息模板 promptTemplate");
    }
    return;
  }
  if (target.kind === "governance_start") {
    if (!target.objectiveTemplate?.trim()) {
      throw new RpcInvalidArgumentError("监督治理触发目标必须填写任务目标 objectiveTemplate");
    }
    return;
  }
  throw new RpcInvalidArgumentError("不支持的触发目标类型");
}

export function normalizeSchedule(s: ScheduleTriggerConfig): ScheduleTriggerConfig {
  return {
    mode: s.mode ?? "cron",
    ...(s.cron !== undefined ? { cron: s.cron.trim() } : {}),
    ...(s.intervalSec !== undefined ? { intervalSec: Math.round(s.intervalSec) } : {}),
    ...(s.onceAtIso !== undefined ? { onceAtIso: s.onceAtIso.trim() } : {}),
    timezone: s.timezone?.trim() ? normalizeTimezone(s.timezone) : "local",
    misfirePolicy: s.misfirePolicy ?? "skip",
    misfireGraceMs: Math.max(60_000, Math.round(s.misfireGraceMs ?? DEFAULT_MISFIRE_GRACE_MS)),
  };
}

export function normalizeFileWatch(f: FileWatchTriggerConfig): FileWatchTriggerConfig {
  return {
    watchRoot: f.watchRoot,
    ...(f.mountAlias?.trim() ? { mountAlias: f.mountAlias.trim() } : {}),
    subpath: (f.subpath ?? "").trim(),
    includeGlobs: (f.includeGlobs ?? ["**/*"]).map((g) => g.trim()).filter(Boolean),
    excludeGlobs: (f.excludeGlobs ?? []).map((g) => g.trim()).filter(Boolean),
    events: f.events && f.events.length > 0 ? [...new Set(f.events)] : ["create", "modify"],
    debounceMs: Math.max(200, Math.min(60_000, Math.round(f.debounceMs ?? 1200))),
    cooldownMs: Math.max(0, Math.min(300_000, Math.round(f.cooldownMs ?? 3000))),
  };
}

export function normalizeWebhook(w?: WebhookTriggerConfig): WebhookTriggerConfig {
  const responseMode =
    w?.responseMode === "sync_json" || w?.responseMode === "sse_stream"
      ? w.responseMode
      : "async_202";
  const syncTimeoutMs =
    w?.syncTimeoutMs !== undefined && Number.isFinite(w.syncTimeoutMs)
      ? Math.max(1_000, Math.min(300_000, Math.round(w.syncTimeoutMs)))
      : undefined;
  return {
    authMode: w?.authMode ?? "bearer",
    ...(w?.secretHeader?.trim() ? { secretHeader: w.secretHeader.trim() } : {}),
    allowedMethods: w?.allowedMethods && w.allowedMethods.length > 0 ? [...new Set(w.allowedMethods)] : ["POST"],
    maxBodyBytes: Math.max(1024, Math.min(1_048_576, Math.round(w?.maxBodyBytes ?? 262_144))),
    rateLimitPerMin: Math.max(1, Math.min(300, Math.round(w?.rateLimitPerMin ?? 30))),
    responseMode,
    ...(syncTimeoutMs !== undefined ? { syncTimeoutMs } : {}),
    ...(w?.responseNodeUid?.trim() ? { responseNodeUid: w.responseNodeUid.trim() } : {}),
    ...(w?.responseBlackboardKey?.trim() ? { responseBlackboardKey: w.responseBlackboardKey.trim() } : {}),
    ...(w?.sessionKeyPath?.trim() ? { sessionKeyPath: w.sessionKeyPath.trim() } : {}),
  };
}

export function normalizeTarget(t: TriggerTarget): TriggerTarget {
  if (t.kind === "graph_run") {
    return {
      kind: "graph_run",
      graphId: t.graphId.trim(),
      branchId: t.branchId?.trim() || "main",
      ...(t.entryNodeUid?.trim() ? { entryNodeUid: t.entryNodeUid.trim() } : {}),
      runMode: t.runMode ?? (t.entryNodeUid ? "from_trigger" : "full"),
      ...(t.goalTemplate?.trim() ? { goalTemplate: t.goalTemplate.trim() } : {}),
    };
  }
  if (t.kind === "assistant_message") {
    return {
      kind: "assistant_message",
      ...(t.graphId?.trim() ? { graphId: t.graphId.trim() } : {}),
      ...(t.threadId?.trim() ? { threadId: t.threadId.trim() } : {}),
      ...(t.threadTitle?.trim() ? { threadTitle: t.threadTitle.trim() } : {}),
      newThreadEachRun: Boolean(t.newThreadEachRun),
      promptTemplate: t.promptTemplate.trim(),
      permissionTier:
        t.permissionTier === "readonly" || t.permissionTier === "autonomous" ? t.permissionTier : "copilot",
    };
  }
  return {
    kind: "governance_start",
    ...(t.graphId?.trim() ? { graphId: t.graphId.trim() } : {}),
    branchId: t.branchId?.trim() || "main",
    ...(t.threadId?.trim() ? { threadId: t.threadId.trim() } : {}),
    objectiveTemplate: t.objectiveTemplate.trim(),
    ...(t.criteria && t.criteria.length > 0 ? { criteria: t.criteria } : {}),
    mode: t.mode === "bounded" ? "bounded" : "proposal",
    humanFinalReview: t.humanFinalReview ?? true,
  };
}
