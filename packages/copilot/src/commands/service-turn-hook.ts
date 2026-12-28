/**
 * @calcite/copilot/commands —— `AssistantService` 回合级斜杠命令展开与 `/goal` 挂接薄桥（保持 assistant-service.ts <= 1200L）。
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AssistantToolGroupId } from "../tools/tool-groups.ts";
import type { AssistantInspectPorts } from "../tools/tool-helpers.ts";
import { expandSlashCommand } from "./slash-registry.ts";
import {
  AssistantGoalStore,
  createUpdateGoalChecklistTool,
  formatActiveGoalContextForTurn,
  runGoalAutonomousContinuation,
} from "./goal-loop.ts";
import { AssistantWaitHookRegistry, createWaitHookTools } from "./wait-hooks.ts";
import type { CopilotSession } from "../service.ts";

export interface SlashAndGoalTurnPlan {
  effectiveContent: string;
  forceReadonly: boolean;
  activateGroups: AssistantToolGroupId[];
  extraTools: ToolDefinition[];
  /** 若当前会话存在进行中/待批准的 Goal 或 Plan，注入至 `<turn_context>` 避免跨回合失忆。 */
  activeGoalContext?: string;
  planRun?: {
    store: AssistantGoalStore;
    objective: string;
  };
  goalRun?: {
    store: AssistantGoalStore;
    objective: string;
    maxRounds: number;
  };
  /** 回合结束/中止时清理 wait/hook 注册表并确保不残留 waiting 状态。 */
  cleanup?: () => void;
}

export function prepareSlashAndGoalTurn(opts: {
  workspaceDir: string;
  graphId: string;
  threadId: string;
  safeContent: string;
  governanceTurn: boolean;
  governanceActive: boolean;
  inspect?: AssistantInspectPorts;
  signal?: AbortSignal;
  now: () => number;
}): SlashAndGoalTurnPlan {
  if (opts.governanceTurn) {
    return { effectiveContent: opts.safeContent, forceReadonly: false, activateGroups: [], extraTools: [] };
  }
  const store = new AssistantGoalStore(opts.workspaceDir, opts.now);
  const existing = opts.governanceActive ? null : store.read(opts.graphId, opts.threadId);
  const expanded = expandSlashCommand(opts.workspaceDir, opts.safeContent);
  const extraTools: ToolDefinition[] = [];
  let waitRegistry: AssistantWaitHookRegistry | undefined;
  const attachWaitHookTools = (): void => {
    if (opts.governanceActive || waitRegistry) return;
    waitRegistry = new AssistantWaitHookRegistry({
      workspaceDir: opts.workspaceDir,
      graphId: opts.graphId,
      threadId: opts.threadId,
      goalStore: store,
      ...(opts.inspect ? { inspect: opts.inspect } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      now: opts.now,
    });
    extraTools.push(...createWaitHookTools(waitRegistry));
  };
  const cleanup = (): void => {
    waitRegistry?.dispose();
  };

  if (expanded.matched) {
    let goalRun: SlashAndGoalTurnPlan["goalRun"];
    let planRun: SlashAndGoalTurnPlan["planRun"];
    if (expanded.goalConfig && !opts.governanceActive) {
      const { objective, maxRounds } = expanded.goalConfig;
      store.startEntry({
        graphId: opts.graphId,
        threadId: opts.threadId,
        kind: "goal",
        objective,
        maxRounds,
        status: "running",
      });
      extraTools.push(
        createUpdateGoalChecklistTool({
          store,
          graphId: opts.graphId,
          threadId: opts.threadId,
          objective,
          maxRounds,
          defaultKind: "goal",
          now: opts.now,
        }),
      );
      attachWaitHookTools();
      goalRun = { store, objective, maxRounds };
    } else if (expanded.planConfig && !opts.governanceActive) {
      const { objective } = expanded.planConfig;
      store.startEntry({
        graphId: opts.graphId,
        threadId: opts.threadId,
        kind: "plan",
        objective,
        maxRounds: 1,
        status: "planning",
      });
      extraTools.push(
        createUpdateGoalChecklistTool({
          store,
          graphId: opts.graphId,
          threadId: opts.threadId,
          objective,
          maxRounds: 1,
          defaultKind: "plan",
          forcePlanMode: true,
          now: opts.now,
        }),
      );
      attachWaitHookTools();
      planRun = { store, objective };
    } else if (!opts.governanceActive) {
      extraTools.push(
        createUpdateGoalChecklistTool({
          store,
          graphId: opts.graphId,
          threadId: opts.threadId,
          objective: existing?.objective || opts.safeContent.trim().slice(0, 120),
          maxRounds: existing?.maxRounds || 4,
          defaultKind: existing?.kind ?? "goal",
          now: opts.now,
        }),
      );
      attachWaitHookTools();
    }
    return {
      effectiveContent: expanded.expandedPrompt,
      forceReadonly: Boolean(expanded.forceReadonly),
      activateGroups: expanded.activateGroups ?? [],
      extraTools,
      ...(!goalRun && !planRun && existing ? { activeGoalContext: formatActiveGoalContextForTurn(existing) } : {}),
      ...(planRun ? { planRun } : {}),
      ...(goalRun ? { goalRun } : {}),
      ...(waitRegistry ? { cleanup } : {}),
    };
  }

  // 所有非治理常态回合均确定性挂载 update_goal_checklist 与 wait_hooks（延迟组），
  // 保证同会话相邻回合 systemPrompt 字节级一致（100% 命中 DeepSeek KV 前缀缓存），同时绝不提前落盘虚假 goal.json。
  if (!opts.governanceActive) {
    extraTools.push(
      createUpdateGoalChecklistTool({
        store,
        graphId: opts.graphId,
        threadId: opts.threadId,
        objective: existing?.objective || opts.safeContent.trim().slice(0, 120),
        maxRounds: existing?.maxRounds || 4,
        defaultKind: existing?.kind ?? "goal",
        now: opts.now,
      }),
    );
    attachWaitHookTools();
  }

  return {
    effectiveContent: opts.safeContent,
    forceReadonly: false,
    activateGroups: [],
    extraTools,
    ...(existing && !opts.governanceActive ? { activeGoalContext: formatActiveGoalContextForTurn(existing) } : {}),
    ...(waitRegistry ? { cleanup } : {}),
  };
}

export async function finalizeGoalLoopIfActive(opts: {
  plan: SlashAndGoalTurnPlan;
  graphId: string;
  threadId: string;
  session: CopilotSession;
  signal: AbortSignal;
  hasClarification?: () => boolean;
  onRoundBanner: (banner: string) => void;
  now: () => number;
}): Promise<void> {
  if (opts.plan.planRun && !opts.signal.aborted) {
    const latest = opts.plan.planRun.store.read(opts.graphId, opts.threadId);
    if (latest && (latest.kind ?? "plan") === "plan" && latest.status === "planning") {
      opts.plan.planRun.store.write({
        ...latest,
        kind: "plan",
        status: "awaiting_approval",
        summary: latest.summary || "规划方案已输出，请审阅后点击「批准并执行」或提出修订意见。",
      });
    }
    return;
  }
  if (!opts.plan.goalRun || opts.signal.aborted) return;
  await runGoalAutonomousContinuation({
    store: opts.plan.goalRun.store,
    graphId: opts.graphId,
    threadId: opts.threadId,
    objective: opts.plan.goalRun.objective,
    maxRounds: opts.plan.goalRun.maxRounds,
    session: opts.session,
    signal: opts.signal,
    ...(opts.hasClarification ? { hasClarification: opts.hasClarification } : {}),
    onRoundBanner: opts.onRoundBanner,
    now: opts.now,
  });
}
