/**
 * @calcite/node-agent v2 —— Pi 治理回合辅助函数（拆自 pi-executor-v2.ts）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  missionBrief,
  type NodeConfig,
  type NodeKnowledgeAccessMode,
  type VaultPort,
} from "@calcite/contract";
import type { CommanderGovernanceBrief } from "../authority-skills.ts";
import type { GovernanceToolset, GovernanceTurn } from "../governance-tools.ts";
import {
  GOVERNANCE_READONLY_BUILTINS,
  READONLY_DEFAULT,
  WRITE_TOOL_NAMES,
} from "../tools-pipeline/guardrails.ts";

export function dedupeNames(names: string[]): string[] {
  return [...new Set(names)];
}

/**
 * G23：把宿主注入的治理回合快照裁剪成本轮提示所需的当前任务摘要。
 * 只含目标、标准、计划状态、消息编号与产物摘要；不生成计划、节点名单或下级数量。
 */
export function governanceBriefFromTurn(turn: GovernanceTurn): CommanderGovernanceBrief {
  const brief: CommanderGovernanceBrief = { team: turn.teamBrief };
  brief.reviews = turn.childReports?.map((report) => ({
    reportId: report.reportId,
    changedCriteria: [...new Set(report.proofs.filter((p) => p.negativeClaimHint?.changed).map((p) => p.criterionId))],
  }));
  if (turn.snapshot) {
    brief.objective = turn.snapshot.order.objective;
    const ownThreads = turn.threads?.filter((t) => t.orderId === turn.snapshot!.order.id);
    brief.mission = missionBrief(turn.snapshot, {
      ...(ownThreads?.length ? { ownThreads } : {}),
      ...(turn.pendingChildThreads?.length ? { pendingChildThreads: turn.pendingChildThreads } : {}),
      ...(turn.requests?.length ? { pendingRequests: turn.requests.filter((r) => r.state === "pending") } : {}),
      ...(turn.returnedEscalations?.length ? { returnedEscalations: turn.returnedEscalations } : {}),
      ...(turn.mountedCabinets?.length ? { mountedCabinets: turn.mountedCabinets } : {}),
      ...(turn.teamBrief ? { team: turn.teamBrief } : {}),
    });
    brief.criteria = turn.snapshot.order.criteria;
    brief.goals = turn.snapshot.goals.map((goal) => ({
      id: goal.id,
      title: goal.title,
      status: goal.status,
    }));
    brief.steps = turn.snapshot.steps.map((step) => ({
      id: step.id,
      status: step.status,
      expected: step.expected,
      assignee: step.assignee.kind === "assistant" ? "助手" : step.assignee.nodeUid,
      goalId: step.goalId,
      needs: step.needs,
    }));
  }
  if (turn.messages && turn.messages.length > 0) {
    brief.messages = turn.messages.map((message) => {
      const payload = message.payload;
      const kind = "kind" in payload ? payload.kind : "proofs" in payload ? "report"
        : "decision" in payload ? payload.decision.kind : "objective" in payload ? "order"
        : "input" in payload ? payload.input.kind : payload.outcome;
      const detail = "decision" in payload && "reason" in payload.decision ? payload.decision.reason
        : "proofs" in payload ? payload.id : "reason" in payload ? payload.reason
        : "input" in payload ? payload.input.reason : "runId" in payload ? payload.runId : message.runId;
      return {
        id: message.id,
        orderId: message.orderId,
        attempt: message.attempt,
        kind,
        detail,
      };
    });
  }
  if (turn.artifacts && turn.artifacts.length > 0) {
    brief.artifacts = turn.artifacts.map((artifact) => ({
      runId: artifact.runId,
      status: artifact.status,
      digest: artifact.digest,
      path: artifact.path,
      bytes: artifact.bytes,
    }));
  }
  return brief;
}

/** 治理回合中根据节点显式挂载的文件柜解析可写目录围栏；未挂载任何文件柜返回空数组（严格只读）。 */
export function canWriteGovernanceCabinet(config: Pick<NodeConfig, "toolMode" | "knowledgeAccess">): boolean {
  return (config.toolMode === "readwrite" || config.toolMode === "custom") &&
    config.knowledgeAccess?.vault !== "off" && config.knowledgeAccess?.vault !== "readonly";
}

export function resolveGovernanceWritableCabinetFolders(
  config: Pick<NodeConfig, "cabinetMounts" | "toolMode" | "knowledgeAccess">,
  vault: VaultPort | undefined,
): string[] {
  if (!vault || !config.cabinetMounts?.length) return [];
  if (!canWriteGovernanceCabinet(config)) {
    return [];
  }
  const cabinets = vault.listTree().cabinets ?? [];
  const folders: string[] = [];
  for (const id of new Set(config.cabinetMounts)) {
    const found = cabinets.find((c) => c.id === id);
    if (found?.folder) folders.push(found.folder);
  }
  return folders;
}

/**
 * 解析节点级全局知识库 / 记忆仓库工具套件的生效访问模式。
 * - `toolMode === "none"` 或显式 `"off"` → `"off"`（既不挂载工具，也不注入馆址指引）
 * - 治理回合或显式 `"readonly"` 或 `toolMode === "readonly"` → `"readonly"`（仅挂载读/检索工具与只读指引）
 * - 缺省（未配置）→ 向后兼容保持 `"readwrite"`
 */
export function resolveNodeKnowledgeAccessMode(
  configured: NodeKnowledgeAccessMode | undefined,
  nodeToolMode: NodeConfig["toolMode"],
  isGovernance: boolean,
): NodeKnowledgeAccessMode {
  if (nodeToolMode === "none" || configured === "off") return "off";
  if (isGovernance || configured === "readonly" || nodeToolMode === "readonly") return "readonly";
  return "readwrite";
}

/**
 * G16/P0：治理回合的工具白名单由治理工具集合反向驱动。
 * - 治理工具集声明的工具名是唯一写入/操作通道；
 * - 内置工具只保留纯只读集合（read/grep/find/ls），绝不按节点 config.tools 直通；
 * - bash / powershell / write / edit 等写或执行工具一律不挂载（即使节点声明了 readwrite）。
 */
export function resolveGovernanceTurnToolWhitelist(
  governanceToolNames: readonly string[],
  config: Pick<NodeConfig, "toolMode" | "tools">,
  primitive: "worker" | "judge" | "script" | "gate" | "subgraph" | "source" | "sink" = "worker",
): string[] {
  const declared =
    config.toolMode === "none"
      ? []
      : config.tools.length > 0
        ? config.tools
        : [...READONLY_DEFAULT];
  const safeBuiltins = declared.filter(
    (name) => GOVERNANCE_READONLY_BUILTINS.has(name) && !WRITE_TOOL_NAMES.has(name),
  );
  const governanceTools = governanceToolNames.filter((name) => !WRITE_TOOL_NAMES.has(name));
  // primitive 仅用于与 resolveToolWhitelist 对齐签名；治理回合不依赖 primitive 默认工具集。
  void primitive;
  return dedupeNames([...governanceTools, ...safeBuiltins]);
}

/**
 * 保留治理会话跨回合复用时，将工具定义委托给当前回合的实时 GovernanceToolset，
 * 防止旧回合工具被跨回合重放，同时维持稳定工具 schema 以命中 KV Cache。
 */
export function wrapRetainedGovernanceToolset(
  toolset: GovernanceToolset,
  getLiveGovernance: () => GovernanceToolset | null,
): GovernanceToolset {
  const wrappedTools: ToolDefinition[] = toolset.tools.map((initial) => ({
    ...initial,
    prepareArguments: (raw: unknown) => {
      const live = getLiveGovernance()?.tools.find((t) => t.name === initial.name);
      if (!live) {
        throw new Error(
          `${initial.name} 不可用：本回合已结束。治理工具不能跨回合复用或重放，请等待宿主注入下一回合。`,
        );
      }
      return live.prepareArguments ? live.prepareArguments(raw) : raw;
    },
    execute: async (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: unknown,
    ) => {
      const live = getLiveGovernance()?.tools.find((t) => t.name === initial.name);
      if (!live) {
        throw new Error(
          `${initial.name} 不可用：本回合已结束。治理工具不能跨回合复用或重放，请等待宿主注入下一回合。`,
        );
      }
      return (live.execute as (...a: unknown[]) => Promise<unknown>)(toolCallId, params, signal, onUpdate, ctx);
    },
  }) as ToolDefinition);
  return {
    tools: wrappedTools,
    names: toolset.names,
    actionId: toolset.actionId,
    get closed() {
      return toolset.closed;
    },
    get wrote() {
      return toolset.wrote;
    },
    close: () => toolset.close(),
  };
}
