/**
 * U11 · 默认触发目标适配器（向后兼容桥梁）。
 *
 * 将既有 `WorkspaceTriggerManagerDeps` 中的 `controller`、`assistantService`、`governanceStart`
 * 注册进 `TriggerTargetRegistry`，使 `TriggerDispatcher` 与 `manager.ts` 仅依赖 `TriggerTargetPort`。
 * 在 U05/U06/U13 完全反向注册后，装配根可直接传入预填充的 `targetRegistry`。
 */
import { redactErrorSecrets, type TriggerRunContext } from "@calcite/contract";
import { WORKSPACE_ASSISTANT_GRAPH_ID, type AssistantService } from "@calcite/copilot";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import type { WorkspaceCatalog } from "@calcite/store";
import type { DaemonRunController } from "../run-controller.ts";
import {
  createTriggerTargetRegistry,
  type TriggerFailureEscalationPort,
  type TriggerTargetPort,
  type TriggerTargetRegistry,
} from "./target-port.ts";
import { renderTemplate } from "./validation.ts";

export interface DefaultTargetAdapterDeps {
  catalog: WorkspaceCatalog;
  controller: DaemonRunController;
  assistantService: AssistantService;
  governanceStart?: (raw: unknown) => Promise<{ orderId: string; revision: number }>;
}

function resolveAssistantGraphId(
  catalog: WorkspaceCatalog,
  preferred?: string,
  allowWorkspaceFallback = false,
): string {
  if (preferred === WORKSPACE_ASSISTANT_GRAPH_ID && allowWorkspaceFallback) return WORKSPACE_ASSISTANT_GRAPH_ID;
  const graphs = catalog.listGraphs();
  if (preferred && graphs.some((g) => g.graphId === preferred)) return preferred;
  const activeId = catalog.getDefaultGraph()?.graphId;
  if (activeId && graphs.some((g) => g.graphId === activeId)) return activeId;
  if (graphs.length > 0) return graphs[0]!.graphId;
  if (allowWorkspaceFallback) return WORKSPACE_ASSISTANT_GRAPH_ID;
  throw new RpcInvalidArgumentError("当前工作区尚无图谱，无法挂载 AI 助手会话");
}

export function createDefaultTriggerTargetRegistry(deps: DefaultTargetAdapterDeps): TriggerTargetRegistry {
  const graphRunPort: TriggerTargetPort<"graph_run"> = {
    kind: "graph_run",
    async dispatch(t, ctx) {
      const { item, fireId, startedAt, reason, payload, changedFiles, headers, query, templateVars } = ctx;
      const meta: Record<string, unknown> = {
        triggerId: item.id,
        triggerName: item.name,
        kind: item.kind,
        fireId,
        firedAt: startedAt,
        firedAtIso: new Date(startedAt).toISOString(),
        reason,
        ...(changedFiles ? { changedFiles } : {}),
        ...(query ? { query } : {}),
      };
      const portOutputs: TriggerRunContext["portOutputs"] = {
        out: { content: payload, dataType: "text" },
        meta: { content: JSON.stringify(meta, null, 2), dataType: "json" },
      };
      let extractedThreadId: string | undefined;
      if (item.kind === "file_watch") {
        portOutputs.files = { content: JSON.stringify(changedFiles ?? [], null, 2), dataType: "json" };
      } else if (item.kind === "webhook") {
        portOutputs.headers = {
          content: JSON.stringify({ headers: headers ?? {}, query: query ?? {} }, null, 2),
          dataType: "json",
        };
        const keyPath = item.webhook?.sessionKeyPath?.trim();
        if (keyPath) {
          const readNested = (root: unknown, segments: string[]): unknown => {
            let cur = root;
            for (const seg of segments) {
              if (!cur || typeof cur !== "object" || Array.isArray(cur)) return undefined;
              cur = (cur as Record<string, unknown>)[seg];
            }
            return cur;
          };
          let rawVal: unknown;
          if (keyPath.startsWith("headers.")) {
            const hName = keyPath.slice("headers.".length).toLowerCase();
            rawVal = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === hName)?.[1];
          } else if (keyPath.startsWith("query.")) {
            rawVal = (query ?? {})[keyPath.slice("query.".length)];
          } else {
            const bodySegs = (keyPath.startsWith("body.") ? keyPath.slice("body.".length) : keyPath)
              .split(".")
              .filter(Boolean);
            try {
              rawVal = readNested(JSON.parse(payload), bodySegs);
            } catch {
              rawVal = undefined;
            }
          }
          if (typeof rawVal === "string" && rawVal.trim()) {
            extractedThreadId = rawVal.trim();
          } else if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
            extractedThreadId = String(rawVal);
          }
        }
        if (extractedThreadId) {
          portOutputs.thread_id = { content: extractedThreadId, dataType: "text" };
        }
      }
      const triggerContext: TriggerRunContext = {
        triggerId: item.id,
        triggerName: item.name,
        kind: item.kind,
        fireId,
        firedAt: startedAt,
        reason,
        ...(t.entryNodeUid ? { entryNodeUid: t.entryNodeUid } : {}),
        ...(extractedThreadId ? { threadId: extractedThreadId } : {}),
        payload,
        meta,
        portOutputs,
      };
      const goalText = t.goalTemplate?.trim()
        ? renderTemplate(t.goalTemplate, templateVars)
        : `[触发器 · ${item.name}] ${payload.slice(0, 240)}`;
      const runTarget =
        t.entryNodeUid && (t.runMode ?? "from_trigger") === "from_trigger"
          ? { mode: "replay_from_node" as const, nodeUid: t.entryNodeUid, rollbackWorkspace: false }
          : t.runMode === "dirty_only"
            ? { mode: "dirty_only" as const }
            : { mode: "full" as const };

      const started = await deps.controller.start({
        graphId: t.graphId,
        branchId: t.branchId || "main",
        target: runTarget,
        goal: { text: goalText, source: "user_supplied" },
        triggerContext,
        ...(extractedThreadId ? { threadId: extractedThreadId } : {}),
      });

      ctx.recordTargetIds({ runId: started.runId, graphId: t.graphId });
      ctx.registerRunBinding(started.runId, t.graphId);
      return { status: "running", runId: started.runId, graphId: t.graphId };
    },
  };

  const assistantMessagePort: TriggerTargetPort<"assistant_message"> = {
    kind: "assistant_message",
    async dispatch(t, ctx) {
      const { item, templateVars } = ctx;
      const graphId = resolveAssistantGraphId(deps.catalog, t.graphId, true);
      let threadId = t.newThreadEachRun ? undefined : t.threadId?.trim();
      if (threadId && !deps.assistantService.getThread(graphId, threadId)) {
        threadId = undefined;
      }
      if (!threadId) {
        const created = deps.assistantService.createThread(graphId, `触发任务 · ${item.name}`);
        threadId = created.threadId;
      }
      const resolvedThreadId = threadId;
      const message = renderTemplate(t.promptTemplate, templateVars);
      ctx.recordTargetIds({ threadId: resolvedThreadId, graphId });

      void deps.assistantService
        .sendMessage(graphId, resolvedThreadId, message, {
          permissionTier: t.permissionTier ?? "copilot",
        })
        .then(() => {
          ctx.onAsyncComplete("succeeded", { threadId: resolvedThreadId, graphId });
        })
        .catch((err) => {
          const msg = redactErrorSecrets(err instanceof Error ? err.message : String(err));
          ctx.onAsyncComplete("failed", { error: msg, threadId: resolvedThreadId, graphId });
        });

      return { status: "running", threadId: resolvedThreadId, graphId };
    },
  };

  const governanceStartPort: TriggerTargetPort<"governance_start"> = {
    kind: "governance_start",
    async dispatch(t, ctx) {
      if (!deps.governanceStart) {
        throw new Error("当前 Daemon 未启用监督治理入口");
      }
      const { item, fireId, templateVars } = ctx;
      const graphId = resolveAssistantGraphId(deps.catalog, t.graphId);
      const branchId = t.branchId || "main";
      let threadId = t.threadId?.trim();
      if (!threadId || !deps.assistantService.getThread(graphId, threadId)) {
        threadId = deps.assistantService.createThread(graphId, `治理触发 · ${item.name}`).threadId;
      }
      const objective = renderTemplate(t.objectiveTemplate, templateVars);
      const criteria =
        t.criteria && t.criteria.length > 0
          ? t.criteria.map((c) => ({ id: c.id, text: c.title }))
          : [{ id: "deliver", text: `按触发目标完成交付：${item.name}` }];
      const res = await deps.governanceStart({
        rootGraphId: graphId,
        branchId,
        threadId,
        objective,
        criteria,
        mode: t.mode ?? "proposal",
        policy: {
          humanFinalReview: t.humanFinalReview ?? true,
        },
        idempotencyKey: `trig:${item.id}:${fireId}`,
      });
      return {
        status: "succeeded",
        orderId: res.orderId,
        threadId,
        graphId,
        completedSynchronously: true,
      };
    },
  };

  return createTriggerTargetRegistry([graphRunPort, assistantMessagePort, governanceStartPort]);
}

export function createDefaultFailureEscalationPort(
  catalog: WorkspaceCatalog,
  assistantService: AssistantService,
): TriggerFailureEscalationPort {
  return {
    async escalate({ item, fireId, errorText, runId, graphId: explicitGraphId }) {
      try {
        const graphId = resolveAssistantGraphId(catalog, explicitGraphId ?? item.graphId, true);
        let threadId = item.failureEscalateThreadId?.trim();
        if (!threadId || !assistantService.getThread(graphId, threadId)) {
          const existing = assistantService.listThreads(graphId);
          threadId = existing[0]?.threadId ?? assistantService.createThread(graphId, "触发器异常诊断").threadId;
        }
        const resolvedThreadId = threadId;
        const prompt = [
          `[自动化触发失败自动升级]`,
          `- 触发器：${item.name}（${item.id}，类型：${item.kind}）`,
          `- 归属单位：${item.unitName}`,
          `- 触发批次：${fireId}`,
          ...(runId ? [`- 关联运行：${runId}`] : []),
          `- 失败原因：${redactErrorSecrets(errorText)}`,
          ``,
          `请分析根因并给出可执行的修复建议（切勿擅自执行高危修改，如需调整图谱请先提交提案供用户确认）。`,
        ].join("\n");
        void assistantService
          .sendMessage(graphId, resolvedThreadId, prompt, {
            permissionTier: "readonly",
            ...(runId ? { contextRefs: [{ runId, error: errorText }] } : {}),
          })
          .catch(() => {
            /* 升级诊断失败绝不反向污染原触发终态 */
          });
        return resolvedThreadId;
      } catch {
        return undefined;
      }
    },
  };
}
