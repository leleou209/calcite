/**
 * @calcite/copilot —— 新版本生态工具组：自动化触发器（U11/W28）、系统与执行环境只读观测（U12）、终端网格只读回放（U10）。
 *
 * 严格遵守安全红线：
 * - `inspect_environment` / `inspect_terminals` 为纯只读观测，绝不提供任意 shell 写入或命令执行；
 * - `manage_triggers` 的写/触发动作受权限档位保护（readonly 禁止，copilot 需 confirm=true），永不暴露明文 Webhook 密钥。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  errorResult,
  READONLY_BLOCK_MESSAGE,
  textResult,
  type AssistantPermissionTier,
  type AssistantToolDeps,
} from "./tool-helpers.ts";

const MAX_TERMINAL_PREVIEW_CHARS = 8_000;

function stripSecretFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSecretFields);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (/^(webhookSecret|rawSecret|plainSecret|secret)$/i.test(k)) continue;
    out[k] = stripSecretFields(v);
  }
  return out;
}

function truncateTerminalOutput(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const rec = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rec };
  for (const key of ["data", "output", "rawBuffer", "text"] as const) {
    if (typeof out[key] === "string" && (out[key] as string).length > MAX_TERMINAL_PREVIEW_CHARS) {
      const full = out[key] as string;
      out[key] = `…[已截断前 ${full.length - MAX_TERMINAL_PREVIEW_CHARS} 字符]\n${full.slice(-MAX_TERMINAL_PREVIEW_CHARS)}`;
      out.truncated = true;
    }
  }
  if (Array.isArray(out.chunks)) {
    let totalChars = 0;
    const kept: unknown[] = [];
    for (let i = out.chunks.length - 1; i >= 0; i -= 1) {
      const chunk = out.chunks[i];
      const len =
        chunk && typeof chunk === "object" && "data" in chunk && typeof (chunk as { data?: unknown }).data === "string"
          ? ((chunk as { data: string }).data).length
          : 0;
      if (totalChars + len > MAX_TERMINAL_PREVIEW_CHARS && kept.length > 0) {
        out.truncated = true;
        break;
      }
      totalChars += len;
      kept.push(chunk);
    }
    kept.reverse();
    out.chunks = kept;
  }
  return out;
}

export function buildAutomationAndRuntimeTools(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
): ToolDefinition[] {
  const out: ToolDefinition[] = [];

  const triggers = deps.inspect?.triggers;
  if (triggers) {
    out.push(
      defineTool({
        name: "manage_triggers",
        label: "管理自动化触发器",
        description:
          "Manage automation triggers (schedule/fileWatch/webhook). Read-only: list/get/history/preview_cron. Write (confirm=true in copilot): create/update/toggle/fire_now/delete.",
        parameters: Type.Object({
          action: Type.Union([
            Type.Literal("list"),
            Type.Literal("get"),
            Type.Literal("history"),
            Type.Literal("preview_cron"),
            Type.Literal("create"),
            Type.Literal("update"),
            Type.Literal("toggle"),
            Type.Literal("fire_now"),
            Type.Literal("delete"),
          ]),
          triggerId: Type.Optional(Type.String()),
          unitId: Type.Optional(Type.String()),
          limit: Type.Optional(Type.Number()),
          enabled: Type.Optional(Type.Boolean()),
          cron: Type.Optional(Type.String()),
          timezone: Type.Optional(Type.String()),
          count: Type.Optional(Type.Number()),
          payload: Type.Optional(Type.String()),
          dryRun: Type.Optional(Type.Boolean()),
          spec: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          confirm: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params) {
          const isReadOnly =
            params.action === "list" ||
            params.action === "get" ||
            params.action === "history" ||
            params.action === "preview_cron";
          if (!isReadOnly) {
            if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
            if (permissionTier === "copilot" && params.confirm !== true) {
              return errorResult("等待用户确认：新建/修改/启停/触发/删除自动化触发器在副驾驶模式下需用户同意后传 confirm=true");
            }
          }
          try {
            if (params.action === "list") {
              return textResult({ ok: true, action: "list", ...((stripSecretFields(triggers.list()) as Record<string, unknown>) ?? {}) });
            }
            if (params.action === "get") {
              const id = params.triggerId?.trim();
              if (!id) return errorResult("get 动作必须提供 triggerId");
              return textResult({ ok: true, action: "get", ...(stripSecretFields(triggers.get(id)) as Record<string, unknown>) });
            }
            if (params.action === "history") {
              const rows = triggers.history({
                ...(params.triggerId?.trim() ? { triggerId: params.triggerId.trim() } : {}),
                ...(params.unitId?.trim() ? { unitId: params.unitId.trim() } : {}),
                ...(typeof params.limit === "number" ? { limit: Math.max(1, Math.min(100, Math.round(params.limit))) } : {}),
              });
              return textResult({ ok: true, action: "history", records: stripSecretFields(rows) });
            }
            if (params.action === "preview_cron") {
              const cron = params.cron?.trim();
              if (!cron) return errorResult("preview_cron 动作必须提供 cron 表达式");
              const res = triggers.previewCron({
                cron,
                ...(params.timezone?.trim() ? { timezone: params.timezone.trim() } : {}),
                ...(typeof params.count === "number" ? { count: Math.max(1, Math.min(20, Math.round(params.count))) } : {}),
              });
              return textResult({ ok: true, action: "preview_cron", ...(res as Record<string, unknown>) });
            }
            if (params.action === "create") {
              if (!params.spec || typeof params.spec !== "object") {
                return errorResult("create 动作必须提供 spec 触发器配置对象");
              }
              const spec: Record<string, unknown> = { ...params.spec };
              // 兼容平铺简写：将顶层 cron/timezone/intervalSec/onceAtIso 归一进 spec.schedule，避免模型因嵌套结构摩擦失败
              if (spec.kind === "schedule") {
                if (!spec.schedule || typeof spec.schedule !== "object" || Array.isArray(spec.schedule)) {
                  const flatCron = typeof spec.cron === "string" && spec.cron.trim() ? spec.cron.trim() : undefined;
                  const flatInterval = typeof spec.intervalSec === "number" ? spec.intervalSec : undefined;
                  const flatOnce =
                    typeof spec.onceAtIso === "string" && spec.onceAtIso.trim() ? spec.onceAtIso.trim() : undefined;
                  const flatTz =
                    typeof spec.timezone === "string" && spec.timezone.trim() ? spec.timezone.trim() : undefined;
                  if (flatCron) {
                    spec.schedule = { mode: "cron", cron: flatCron, ...(flatTz ? { timezone: flatTz } : {}) };
                    delete spec.cron;
                    delete spec.timezone;
                  } else if (flatInterval !== undefined) {
                    spec.schedule = { mode: "interval", intervalSec: flatInterval, ...(flatTz ? { timezone: flatTz } : {}) };
                    delete spec.intervalSec;
                    delete spec.timezone;
                  } else if (flatOnce) {
                    spec.schedule = { mode: "once", onceAtIso: flatOnce, ...(flatTz ? { timezone: flatTz } : {}) };
                    delete spec.onceAtIso;
                    delete spec.timezone;
                  }
                } else {
                  const sched = { ...(spec.schedule as Record<string, unknown>) };
                  if (!sched.mode) {
                    if (typeof sched.cron === "string" && sched.cron.trim()) sched.mode = "cron";
                    else if (typeof sched.intervalSec === "number") sched.mode = "interval";
                    else if (typeof sched.onceAtIso === "string" && sched.onceAtIso.trim()) sched.mode = "once";
                  }
                  spec.schedule = sched;
                }
              }
              if (typeof spec.payload === "string" && spec.payloadTemplate === undefined) {
                spec.payloadTemplate = spec.payload;
                delete spec.payload;
              }
              if (!spec.target) {
                const targetGraphId =
                  typeof spec.graphId === "string" && spec.graphId.trim() ? spec.graphId.trim() : deps.graphId;
                const targetBranchId =
                  typeof spec.branchId === "string" && spec.branchId.trim() ? spec.branchId.trim() : "main";
                spec.target = { kind: "graph_run", graphId: targetGraphId, branchId: targetBranchId };
              }
              const created = await triggers.create(spec);
              return textResult({ ok: true, action: "create", ...(stripSecretFields(created) as Record<string, unknown>) });
            }
            if (params.action === "update") {
              const id = params.triggerId?.trim();
              if (!id) return errorResult("update 动作必须提供 triggerId");
              if (!params.spec || typeof params.spec !== "object") {
                return errorResult("update 动作必须提供 spec 更新字段");
              }
              const updated = await triggers.update(id, params.spec);
              return textResult({ ok: true, action: "update", ...(stripSecretFields(updated) as Record<string, unknown>) });
            }
            if (params.action === "toggle") {
              const id = params.triggerId?.trim();
              if (!id) return errorResult("toggle 动作必须提供 triggerId");
              if (typeof params.enabled !== "boolean") return errorResult("toggle 动作必须提供布尔值 enabled");
              const toggled = await triggers.toggle(id, params.enabled);
              return textResult({ ok: true, action: "toggle", ...(stripSecretFields(toggled) as Record<string, unknown>) });
            }
            if (params.action === "fire_now") {
              const id = params.triggerId?.trim();
              if (!id) return errorResult("fire_now 动作必须提供 triggerId");
              const fired = await triggers.fireNow(id, {
                ...(typeof params.payload === "string" ? { payload: params.payload } : {}),
                ...(typeof params.dryRun === "boolean" ? { dryRun: params.dryRun } : {}),
              });
              return textResult({ ok: true, action: "fire_now", ...(stripSecretFields(fired) as Record<string, unknown>) });
            }
            if (params.action === "delete") {
              const id = params.triggerId?.trim();
              if (!id) return errorResult("delete 动作必须提供 triggerId");
              const deleted = await triggers.delete(id);
              return textResult({ ok: true, action: "delete", ...(deleted as Record<string, unknown>) });
            }
            return errorResult(`未知 manage_triggers 动作：${String(params.action)}`);
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
  }

  const environment = deps.inspect?.environment;
  if (environment) {
    out.push(
      defineTool({
        name: "inspect_environment",
        label: "检测本机能力与运行环境",
        description: "Read-only host capabilities (Node/Python/Git/Docker/browser/desktop) and managed environments.",
        parameters: Type.Object({
          scope: Type.Optional(
            Type.Union([Type.Literal("all"), Type.Literal("capabilities"), Type.Literal("environments")]),
          ),
          refresh: Type.Optional(Type.Boolean()),
        }),
        async execute(_id, params) {
          const scope = params.scope ?? "all";
          try {
            const payload: Record<string, unknown> = { ok: true, scope };
            const needCaps = scope === "all" || scope === "capabilities";
            const needEnvs = scope === "all" || scope === "environments";
            const [caps, envs] = await Promise.all([
              needCaps
                ? environment.capabilities({
                    ...(typeof params.refresh === "boolean" ? { refresh: params.refresh } : {}),
                  })
                : Promise.resolve(undefined),
              needEnvs ? environment.listEnvironments() : Promise.resolve(undefined),
            ]);
            if (needCaps) payload.capabilities = caps;
            if (needEnvs) payload.environments = envs;
            return textResult(payload);
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
  }

  const terminals = deps.inspect?.terminals;
  if (terminals) {
    out.push(
      defineTool({
        name: "inspect_terminals",
        label: "只读查看终端网格会话",
        description: "Read-only terminal grid inspection: action='list' or action='read' with sessionId.",
        parameters: Type.Object({
          action: Type.Union([Type.Literal("list"), Type.Literal("read")]),
          sessionId: Type.Optional(Type.String()),
          afterSeq: Type.Optional(Type.Number()),
        }),
        async execute(_id, params) {
          try {
            if (params.action === "list") {
              const sessions = terminals.list();
              return textResult({ ok: true, action: "list", sessions });
            }
            const sid = params.sessionId?.trim();
            if (!sid) return errorResult("read 动作必须提供 sessionId");
            const snapshot = terminals.read(sid, typeof params.afterSeq === "number" ? params.afterSeq : 0);
            return textResult({
              ok: true,
              action: "read",
              sessionId: sid,
              ...(truncateTerminalOutput(snapshot) as Record<string, unknown>),
            });
          } catch (err) {
            return errorResult((err as Error).message);
          }
        },
      }),
    );
  }

  return out;
}
