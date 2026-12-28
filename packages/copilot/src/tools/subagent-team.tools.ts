/**
 * @calcite/copilot/tools —— 助手侧子智能体（Subagent）与蜂群（Agent Team）编排工具。
 *
 * 严格遵循用户架构定调：
 * - 前台 AI 助手本体始终仅读项目文件，绝不直接写入项目源码；
 * - 需要大范围读长文档/扫目录或轻量修改项目文件时，通过本工具组委派给已启用的助手子智能体
 *   （Explore / Builder / general-purpose / 自定义子智能体）或已就绪的外置 CLI（Claude / Pi / Codex）；
 * - 蜂群成员强制严格从已有注册目录中选择。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AssistantPermissionTier, AssistantToolDeps } from "./tool-helpers.ts";
import { errorResult, textResult } from "./tool-helpers.ts";

export function buildSubagentTeamTools(
  deps: AssistantToolDeps,
  permissionTier: AssistantPermissionTier,
): ToolDefinition[] {
  const port = deps.inspect?.subagents;
  if (!port) return [];
  const readonlyOnly = permissionTier === "readonly";

  const listAgents = defineTool({
    name: "list_assistant_agents",
    label: "查看可用助手子智能体与外置 CLI 目录",
    description:
      "列出当前助手侧所有可用的子智能体（Explore 只读探索者 / Builder 读写构建者 / general-purpose / 用户自定义）以及本机已就绪的外置 CLI 借用引擎（ext:claude / ext:pi / ext:codex）。拉起子智能体或蜂群前优先调用此工具确认合法 agentId。",
    parameters: Type.Object({}),
    async execute() {
      try {
        const cat = await port.getCatalog();
        return textResult({
          foregroundRule: "前台 AI 助手本体仅读项目文件；文件修改必须通过已启用的 Builder / general-purpose / 自定义读写子智能体或外置 CLI 完成。",
          assistantAgents: cat.assistantAgents.map((a) => ({
            id: a.id,
            name: a.name,
            enabled: a.enabled,
            builtin: a.builtin,
            toolProfile: a.toolProfile,
            modelMode: a.modelMode,
            ...(a.modelOverride ? { modelOverride: a.modelOverride } : {}),
            description: a.description,
          })),
          externalClis: cat.externalClis.map((c) => ({
            id: c.id,
            name: c.name,
            available: c.available,
            trusted: c.trusted,
            ...(c.version ? { version: c.version } : {}),
          })),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const spawnSubagent = defineTool({
    name: "spawn_subagent",
    label: "拉起单个助手子智能体",
    description:
      "从已启用的助手子智能体目录（如 builtin:explore、builtin:builder、builtin:general-purpose、custom:*）或已就绪的外置 CLI（ext:claude / ext:pi / ext:codex）中拉起 1 个子智能体执行具体任务。严禁编造未注册的 agentId。",
    parameters: Type.Object({
      agentId: Type.String({
        minLength: 1,
        description: "已注册的子智能体 ID（如 builtin:explore / builtin:builder / builtin:general-purpose / custom:* / ext:claude / ext:pi / ext:codex）",
      }),
      task: Type.String({ minLength: 1, description: "明确、可执行的任务指令" }),
      contextBrief: Type.Optional(Type.String({ description: "传给子智能体的背景摘要（可选）" })),
    }),
    async execute(_id, params) {
      try {
        const res = await port.spawnSubagent({
          agentId: params.agentId,
          task: params.task,
          ...(params.contextBrief ? { contextBrief: params.contextBrief } : {}),
          readonlyOnly,
        });
        return textResult({
          runId: res.runId,
          agentId: res.agentId,
          agentName: res.agentName,
          agentKind: res.agentKind,
          status: res.status,
          durationMs: res.durationMs,
          changedFiles: res.changedFiles,
          output: res.outputFull ?? res.outputPreview ?? "",
          ...(res.error ? { error: res.error } : {}),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const launchAgentTeam = defineTool({
    name: "launch_agent_team",
    label: "拉起助手蜂群（Agent Team）",
    description:
      "从已注册的助手子智能体/外置 CLI 目录中挑选多名成员并行协作完成复合任务（最多 8 人，成员 agentId 必须全部存在于已有目录中）。适合并行探索多个模块或分工调研+轻量修改；大规模可复用流水线请优先建议转为画布图工作流。",
    parameters: Type.Object({
      teamName: Type.String({ minLength: 1, description: "本次蜂群任务名称" }),
      contextBrief: Type.Optional(Type.String({ description: "全员共享的背景简报" })),
      maxConcurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
      members: Type.Array(
        Type.Object({
          agentId: Type.String({ minLength: 1, description: "已有目录中的合法 agentId" }),
          role: Type.Optional(Type.String({ description: "本次分工标签（如：前端检索 / 修复实现）" })),
          task: Type.String({ minLength: 1, description: "分配给该成员的具体子任务" }),
        }),
        { minItems: 1, maxItems: 8 },
      ),
    }),
    async execute(_id, params) {
      try {
        const res = await port.launchAgentTeam({
          teamName: params.teamName,
          members: params.members,
          ...(params.contextBrief ? { contextBrief: params.contextBrief } : {}),
          ...(params.maxConcurrency ? { maxConcurrency: params.maxConcurrency } : {}),
          readonlyOnly,
        });
        return textResult({
          teamId: res.teamId,
          teamName: res.teamName,
          okCount: res.okCount,
          failedCount: res.failedCount,
          changedFiles: res.changedFiles,
          members: res.members.map((m) => ({
            runId: m.runId,
            role: m.roleLabel,
            agentId: m.agentId,
            agentName: m.agentName,
            status: m.status,
            durationMs: m.durationMs,
            changedFiles: m.changedFiles,
            output: (m.outputFull ?? m.outputPreview ?? "").slice(0, 1600),
            ...(m.error ? { error: m.error } : {}),
          })),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const inspectRuns = defineTool({
    name: "inspect_subagent_runs",
    label: "查看子智能体与蜂群运行记录",
    description: "查看最近拉起的助手子智能体与蜂群成员的实时状态、耗时及修改过的文件列表。",
    parameters: Type.Object({
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
    }),
    async execute(_id, params) {
      try {
        return textResult({ runs: port.listRuns(params.limit ?? 15) });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  return [listAgents, spawnSubagent, launchAgentTeam, inspectRuns];
}
