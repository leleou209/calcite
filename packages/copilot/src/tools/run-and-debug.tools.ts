/**
 * @calcite/copilot —— 运行状态、诊断对比、验收核验与室沙箱试跑工具组。
 *
 * 从 tools.ts 拆分而来（U06 · AG-06）。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  buildRunCompareUiArtifact,
  buildRunDiagnosticsUiArtifact,
  type RunCompareUiInput,
  type RunDiagnosticsUiInput,
} from "@calcite/openui";
import {
  errorResult,
  READONLY_BLOCK_MESSAGE,
  textResult,
  unavailable,
  type AssistantPermissionTier,
  type AssistantToolDeps,
} from "./tool-helpers.ts";

export interface RunAndDebugToolGroup {
  listRuns: ToolDefinition;
  inspectRunView: ToolDefinition;
  inspectToolTraces: ToolDefinition;
  inspectSlotEntries: ToolDefinition;
  inspectBlackboard: ToolDefinition;
  listConfiguredModels: ToolDefinition;
  askClarification: ToolDefinition;
  startRun: ToolDefinition;
  stopRun: ToolDefinition;
  inspectAcceptance: ToolDefinition;
  compareAcceptance: ToolDefinition;
  startChamberTest: ToolDefinition;
  compareRuns: ToolDefinition;
  inspectRunMetrics: ToolDefinition;
}

export function buildRunAndDebugTools(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
): RunAndDebugToolGroup {
  const listRuns = defineTool({
    name: "list_runs",
    label: "列出运行",
    description: "List runs for the current graph (runId, status, cost, timestamps).",
    parameters: Type.Object({}),
    async execute() {
      if (!deps.inspect) return errorResult(unavailable("list_runs"));
      return textResult(await deps.inspect.listRuns(deps.graphId));
    },
  });

  const inspectRunView = defineTool({
    name: "inspect_run_view",
    label: "查看运行视图",
    description: "Read derived run view (node statuses, verdicts, acceptance, cost). Prefer inspect_run_bundle for full triage.",
    parameters: Type.Object({ runId: Type.String() }),
    async execute(_id, params) {
      if (!deps.inspect) return errorResult(unavailable("inspect_run_view"));
      return textResult(await deps.inspect.runView(deps.graphId, params.runId));
    },
  });

  const inspectToolTraces = defineTool({
    name: "inspect_tool_traces",
    label: "查看工具留痕",
    description:
      "Read tool call traces for a run. Supports optional nodeUid, status ('ok'|'error'|'running'), and limit (default 50).",
    parameters: Type.Object({
      runId: Type.String(),
      nodeUid: Type.Optional(Type.String()),
      status: Type.Optional(Type.Union([Type.Literal("ok"), Type.Literal("error"), Type.Literal("running")])),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_id, params) {
      if (!deps.inspect) return errorResult(unavailable("inspect_tool_traces"));
      const raw = await deps.inspect.runTools(deps.graphId, params.runId);
      if (!Array.isArray(raw)) return textResult(raw);
      const hasFilter =
        Boolean(params.nodeUid?.trim()) ||
        params.status !== undefined ||
        typeof params.limit === "number";
      if (!hasFilter) return textResult(raw);
      const nodeUid = params.nodeUid?.trim();
      const limit = Math.max(1, Math.min(200, Math.round(params.limit ?? 50)));
      const filtered = raw.filter((item) => {
        if (!item || typeof item !== "object") return true;
        const rec = item as Record<string, unknown>;
        if (nodeUid && rec.nodeUid !== nodeUid) return false;
        if (params.status && rec.status !== params.status) return false;
        return true;
      });
      return textResult(filtered.slice(-limit));
    },
  });

  const inspectSlotEntries = defineTool({
    name: "inspect_slot_entries",
    label: "查看槽位留档",
    description: "Read node multi-round slot entries (by nodeUid) or full run outputs summary (by runId).",
    parameters: Type.Object({
      nodeUid: Type.Optional(Type.String()),
      runId: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (!deps.inspect) return errorResult(unavailable("inspect_slot_entries"));
      const nodeUid =
        typeof params.nodeUid === "string" && params.nodeUid.trim().length > 0
          ? params.nodeUid.trim()
          : undefined;
      const runId =
        typeof params.runId === "string" && params.runId.trim().length > 0
          ? params.runId.trim()
          : undefined;
      if (!nodeUid && !runId) {
        return errorResult("请提供 nodeUid 或 runId");
      }
      try {
        return textResult(await deps.inspect.listEntries(deps.graphId, nodeUid, runId));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const inspectBlackboard = defineTool({
    name: "inspect_blackboard",
    label: "查看黑板",
    description: "Read graph blackboard snapshot by branchId or LangGraph session threadId.",
    parameters: Type.Object({
      branchId: Type.Optional(Type.String()),
      threadId: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (!deps.inspect) return errorResult(unavailable("inspect_blackboard"));
      const threadId = params.threadId?.trim() || undefined;
      const branchId = params.branchId?.trim() || "main";
      const raw = await deps.inspect.readBlackboard(deps.graphId, params.branchId, threadId);
      const slots =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const keys = Object.keys(slots).sort();
      return textResult({
        ok: true,
        graphId: deps.graphId,
        scope: threadId ? "thread" : "branch",
        ...(threadId ? { threadId } : { branchId }),
        slotCount: keys.length,
        keys,
        slots,
      });
    },
  });

  const listConfiguredModels = defineTool({
    name: "list_configured_models",
    label: "列出已配模型",
    description:
      "List configured loaded models sorted by recommended/tier/generation (hides legacy by default). Pick status=recommended|current verbatim. Filter by purpose (general/reasoning/fast) or modality (chat/image/video/music/3d/audio).",
    parameters: Type.Object({
      purpose: Type.Optional(Type.Union([Type.Literal("general"), Type.Literal("reasoning"), Type.Literal("fast")])),
      modality: Type.Optional(
        Type.Union([
          Type.Literal("chat"),
          Type.Literal("image"),
          Type.Literal("video"),
          Type.Literal("music"),
          Type.Literal("3d"),
          Type.Literal("audio"),
        ]),
      ),
      includeLegacy: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      if (!deps.inspect) return errorResult(unavailable("list_configured_models"));
      return textResult(await deps.inspect.listConfiguredModels(params));
    },
  });

  const askClarification = defineTool({
    name: "ask_clarification",
    label: "向人类提问",
    description: "Ask the user a structured clarification question with options (read-only).",
    parameters: Type.Object({
      question: Type.String(),
      options: Type.Optional(Type.Array(Type.String())),
      allowFreeText: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const options = (params.options ?? []).map((o) => String(o));
      if (deps.clarification) {
        deps.clarification.submit({
          question: params.question,
          options,
          ...(params.allowFreeText !== undefined ? { allowFreeText: !!params.allowFreeText } : {}),
        });
      }
      return textResult({ asked: true, question: params.question, options });
    },
  });

  const startRun = defineTool({
    name: "start_run",
    label: "发起试运行",
    description:
      "Start a bounded trial run (budgetUsd <= 5). Supports threadId, forkFromCheckpointId, focusNodeUid, statePatch, and optional waitForCompletion (timeoutMs<=120000).",
    parameters: Type.Object({
      graphId: Type.Optional(Type.String()),
      branchId: Type.Optional(Type.String()),
      budgetUsd: Type.Optional(Type.Number()),
      focusNodeUid: Type.Optional(Type.String()),
      threadId: Type.Optional(Type.String()),
      forkFromCheckpointId: Type.Optional(Type.String()),
      statePatch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      waitForCompletion: Type.Optional(Type.Boolean()),
      timeoutMs: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, signal) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (!deps.inspect?.startRun) return errorResult(unavailable("start_run"));
      const budgetUsd = params.budgetUsd === undefined ? 1 : Number(params.budgetUsd);
      if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 5) {
        return errorResult("budgetUsd 需在 (0, 5] 美元之间（防止失控烧钱）");
      }
      const timeoutMs =
        params.timeoutMs !== undefined
          ? Math.max(500, Math.min(120_000, Math.round(Number(params.timeoutMs) || 60_000)))
          : undefined;
      try {
        return textResult(await deps.inspect.startRun({
          graphId: deps.graphId,
          ...(typeof params.branchId === "string" ? { branchId: params.branchId } : {}),
          budgetUsd,
          ...(typeof params.focusNodeUid === "string" ? { focusNodeUid: params.focusNodeUid } : {}),
          ...(typeof params.threadId === "string" && params.threadId.trim() ? { threadId: params.threadId.trim() } : {}),
          ...(typeof params.forkFromCheckpointId === "string" && params.forkFromCheckpointId.trim()
            ? { forkFromCheckpointId: params.forkFromCheckpointId.trim() }
            : {}),
          ...(params.statePatch && typeof params.statePatch === "object" && !Array.isArray(params.statePatch)
            ? { statePatch: params.statePatch as Record<string, unknown> }
            : {}),
          ...(params.waitForCompletion === true ? { waitForCompletion: true } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(signal ? { signal } : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const stopRun = defineTool({
    name: "stop_run",
    label: "中止试运行",
    description: "Abort a running trial run by runId.",
    parameters: Type.Object({ runId: Type.String() }),
    async execute(_id, params) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (!deps.inspect?.stopRun) return errorResult(unavailable("stop_run"));
      try {
        return textResult(await deps.inspect.stopRun(params.runId));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const inspectAcceptance = defineTool({
    name: "inspect_acceptance",
    label: "查看验收标准与结果",
    description: "Read declared acceptance criteria and latest/specified run evaluation.",
    parameters: Type.Object({
      nodeUid: Type.Optional(Type.String()),
      runId: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.inspectAcceptance) return errorResult(unavailable("inspect_acceptance"));
      try {
        return textResult(await deps.inspect.inspectAcceptance({
          graphId: deps.graphId,
          ...(typeof params.nodeUid === "string" ? { nodeUid: params.nodeUid } : {}),
          ...(typeof params.runId === "string" ? { runId: params.runId } : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const compareAcceptance = defineTool({
    name: "compare_acceptance",
    label: "比对验收",
    description: "Compare run outputs/verdicts against declared acceptance criteria item by item.",
    parameters: Type.Object({
      nodeUid: Type.Optional(Type.String()),
      runId: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.compareAcceptance) return errorResult(unavailable("compare_acceptance"));
      try {
        return textResult(await deps.inspect.compareAcceptance({
          graphId: deps.graphId,
          ...(typeof params.nodeUid === "string" ? { nodeUid: params.nodeUid } : {}),
          ...(typeof params.runId === "string" ? { runId: params.runId } : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const startChamberTest = defineTool({
    name: "start_chamber_test",
    label: "发起子流程试跑",
    description:
      "Run an isolated chamber sandbox test (budgetUsd <= 5, optional waitForCompletion/timeoutMs<=120000). Blocked in readonly.",
    parameters: Type.Object({
      chamberPath: Type.Array(Type.String()),
      chamberInputs: Type.Optional(Type.Record(Type.String(), Type.String())),
      budgetUsd: Type.Optional(Type.Number()),
      branchId: Type.Optional(Type.String()),
      waitForCompletion: Type.Optional(Type.Boolean()),
      timeoutMs: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, signal) {
      if (permissionTier === "readonly") return errorResult(READONLY_BLOCK_MESSAGE);
      if (!deps.inspect?.startChamberTest) return errorResult(unavailable("start_chamber_test"));
      if (!Array.isArray(params.chamberPath) || params.chamberPath.length === 0) {
        return errorResult("chamberPath 必须是非空字符串数组");
      }
      const budgetUsd = params.budgetUsd === undefined ? 1 : Number(params.budgetUsd);
      if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 5) {
        return errorResult("budgetUsd 需在 (0, 5] 美元之间（防止失控烧钱）");
      }
      const timeoutMs =
        params.timeoutMs !== undefined
          ? Math.max(500, Math.min(120_000, Math.round(Number(params.timeoutMs) || 60_000)))
          : undefined;
      try {
        return textResult(await deps.inspect.startChamberTest({
          graphId: deps.graphId,
          chamberPath: params.chamberPath,
          ...(params.chamberInputs !== undefined ? { chamberInputs: params.chamberInputs } : {}),
          budgetUsd,
          ...(typeof params.branchId === "string" ? { branchId: params.branchId } : {}),
          ...(params.waitForCompletion === true ? { waitForCompletion: true } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(signal ? { signal } : {}),
        }));
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const compareRuns = defineTool({
    name: "compare_runs",
    label: "对比两次运行",
    description: "Diff two runs (runIdA vs runIdB): per-node status/verdict/cost, duration, artifacts, and acceptance.",
    parameters: Type.Object({
      runIdA: Type.String(),
      runIdB: Type.String(),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.compareRuns) return errorResult(unavailable("compare_runs"));
      try {
        const comparison = await deps.inspect.compareRuns({
          graphId: deps.graphId,
          runIdA: params.runIdA,
          runIdB: params.runIdB,
        });
        if (comparison && typeof comparison === "object" && !Array.isArray(comparison)) {
          const rec = comparison as Record<string, unknown>;
          if (typeof rec.runIdA === "string" && typeof rec.runIdB === "string") {
            const uiArtifact = buildRunCompareUiArtifact(rec as unknown as RunCompareUiInput);
            return {
              content: [{ type: "text", text: JSON.stringify({ ...rec, uiArtifactAttached: true }) }],
              details: { uiArtifact },
            };
          }
        }
        return textResult(comparison);
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  const inspectRunMetrics = defineTool({
    name: "inspect_run_metrics",
    label: "分析运行效率指标",
    description: "Analyze run efficiency metrics (duration, critical path, speedup, cache ratio, slowest nodes, hints).",
    parameters: Type.Object({
      runId: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      if (!deps.inspect?.inspectRunMetrics) return errorResult(unavailable("inspect_run_metrics"));
      try {
        const metrics = await deps.inspect.inspectRunMetrics({
          graphId: deps.graphId,
          ...(typeof params.runId === "string" && params.runId.trim().length > 0
            ? { runId: params.runId.trim() }
            : {}),
        });
        if (metrics && typeof metrics === "object" && !Array.isArray(metrics)) {
          const rec = metrics as Record<string, unknown>;
          if (rec.hasRun !== false && (typeof rec.runId === "string" || typeof rec.totalDurationMs === "number")) {
            const uiArtifact = buildRunDiagnosticsUiArtifact(rec as RunDiagnosticsUiInput);
            return {
              content: [{ type: "text", text: JSON.stringify({ ...rec, uiArtifactAttached: true }) }],
              details: { uiArtifact },
            };
          }
        }
        return textResult(metrics);
      } catch (err) {
        return errorResult((err as Error).message);
      }
    },
  });

  return {
    listRuns,
    inspectRunView,
    inspectToolTraces,
    inspectSlotEntries,
    inspectBlackboard,
    listConfiguredModels,
    askClarification,
    startRun,
    stopRun,
    inspectAcceptance,
    compareAcceptance,
    startChamberTest,
    compareRuns,
    inspectRunMetrics,
  };
}
