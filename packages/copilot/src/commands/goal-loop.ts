/**
 * @calcite/copilot/commands —— `/goal` 长程自治目标持久化状态、步骤清单工具与多轮核验续跑循环。
 *
 * 落盘：与对应会话线程同目录 `<threadDir>/goal.json`（不污染 `messages.jsonl` 与既有 `meta.json`）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { assertSafeId } from "@calcite/contract";
import { WORKSPACE_ASSISTANT_GRAPH_ID } from "../assistant-store.ts";
import type { CopilotSession } from "../service.ts";

export type AssistantGoalKind = "goal" | "plan";
export type AssistantGoalStepStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";
export type AssistantGoalPlanStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";
export type AssistantGoalStatus =
  | "planning"
  | "awaiting_approval"
  | "running"
  | "waiting"
  | "completed"
  | "paused"
  | "stopped"
  | "failed";

export type AssistantWaitHookKind =
  | "file_change"
  | "run_status"
  | "subagent_done"
  | "terminal_output"
  | "trigger_fired"
  | "http_health";

export interface AssistantWaitHookView {
  hookId: string;
  kind: AssistantWaitHookKind;
  label: string;
  target: string;
  status: "armed" | "triggered" | "cancelled";
  createdAt: number;
  matchedAt?: number;
  detail?: string;
}

export interface AssistantGoalWaitingState {
  reason: string;
  mode: "any" | "all";
  startedAt: number;
  deadlineAt: number;
  hooks: AssistantWaitHookView[];
}

export interface AssistantGoalWakeupRecord {
  wokeBy: "hook" | "timeout" | "manual_wake" | "aborted";
  at: number;
  waitedMs: number;
  summary: string;
}

/** Level 3 · 可执行原子步骤（将实际工具调用/代码或画布改动锚定到所属 Plan）。 */
export interface AssistantGoalStep {
  id: string;
  title: string;
  status: AssistantGoalStepStatus;
  note?: string;
}

/** Level 2 · 阶段规划（Goal 下的子目标与行为指向，细分为多个可执行 Step，执行期自动推进）。 */
export interface AssistantGoalPlan {
  id: string;
  title: string;
  outcome?: string;
  status: AssistantGoalPlanStatus;
  steps: AssistantGoalStep[];
}

export interface AssistantGoalArchiveEntry {
  goalId: string;
  kind: AssistantGoalKind;
  objective: string;
  status: AssistantGoalStatus;
  planDoneCount?: number;
  planTotalCount?: number;
  doneCount: number;
  totalCount: number;
  startedAt: number;
  updatedAt: number;
  summary?: string;
}

export interface AssistantGoalState {
  goalId: string;
  graphId: string;
  threadId: string;
  /** "goal"=推进中/常态多步目标（含自动分解的 plans/steps）；"plan"=用户显式 /plan 触发的只读预规划态。 */
  kind?: AssistantGoalKind;
  /** Level 1 · AI 理解用户真实意图后归纳的大方向。 */
  objective: string;
  /** 计划书 / 需求解析说明（/plan 产出的正式计划书，或 /goal 自行拆解 Plan 表时的需求解析说明）。 */
  planDoc?: string;
  status: AssistantGoalStatus;
  round: number;
  maxRounds: number;
  /** Level 2 → Level 3 · 阶段 Plan 及其细分的原子 Step（三级主干）。 */
  plans?: AssistantGoalPlan[];
  /** 展平后的全部 Level 3 Step 视图（自动与 plans 保持同步，兼容旧消费者）。 */
  steps: AssistantGoalStep[];
  /** 当前 `wait_for_hooks` 多头监听与定时等待快照（唤醒后清除）。 */
  waiting?: AssistantGoalWaitingState;
  /** 最近一次等待唤醒摘要（供 UI 与上下文回溯）。 */
  lastWakeup?: AssistantGoalWakeupRecord;
  startedAt: number;
  updatedAt: number;
  summary?: string;
  /** 本会话此前已归档的真实大目标历史（最多保留最近 20 条，绝不混入普通聊天）。 */
  history?: AssistantGoalArchiveEntry[];
}

const MAX_GOAL_ARCHIVE_ENTRIES = 20;

/** 自底向上：由下属 Level 3 Steps 自动派生 Level 2 Plan 状态。 */
export function derivePlanStatus(
  steps: readonly AssistantGoalStep[],
  fallback: AssistantGoalPlanStatus = "pending",
): AssistantGoalPlanStatus {
  if (steps.length === 0) return fallback;
  if (steps.some((s) => s.status === "failed")) return "failed";
  if (steps.every((s) => s.status === "skipped")) return "skipped";
  const hasDone = steps.some((s) => s.status === "done");
  if (hasDone && steps.every((s) => s.status === "done" || s.status === "skipped")) return "done";
  if (steps.some((s) => s.status === "in_progress") || hasDone) return "in_progress";
  return "pending";
}

function flattenPlansToSteps(plans: readonly AssistantGoalPlan[]): AssistantGoalStep[] {
  const out: AssistantGoalStep[] = [];
  for (const plan of plans) {
    for (const step of plan.steps) {
      out.push({ ...step });
    }
  }
  return out;
}

function toArchiveEntry(state: AssistantGoalState): AssistantGoalArchiveEntry {
  const plans = state.plans ?? [];
  const steps = plans.length > 0 ? flattenPlansToSteps(plans) : state.steps;
  const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
  const planDoneCount = plans.filter((p) => p.status === "done" || p.status === "skipped").length;
  return {
    goalId: state.goalId,
    kind: state.kind ?? "goal",
    objective: state.objective,
    status: state.status,
    ...(plans.length > 0 ? { planDoneCount, planTotalCount: plans.length } : {}),
    doneCount,
    totalCount: steps.length,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    ...(state.summary ? { summary: state.summary } : {}),
  };
}

function appendArchiveHistory(
  existing: AssistantGoalState | null,
): AssistantGoalArchiveEntry[] {
  const history: AssistantGoalArchiveEntry[] = [...(existing?.history ?? [])];
  if (existing && existing.objective.trim().length > 0) {
    const archived = toArchiveEntry(existing);
    const filtered = history.filter((item) => item.goalId !== archived.goalId);
    filtered.push(archived);
    return filtered.slice(-MAX_GOAL_ARCHIVE_ENTRIES);
  }
  return history;
}

export class AssistantGoalStore {
  private readonly workspaceDir: string;
  private readonly now: () => number;

  constructor(workspaceDir: string, now: () => number = () => Date.now()) {
    this.workspaceDir = resolve(workspaceDir);
    this.now = now;
  }

  private goalFilePath(graphId: string, threadId: string): string {
    assertSafeId(threadId, "threadId");
    if (graphId === WORKSPACE_ASSISTANT_GRAPH_ID) {
      return join(this.workspaceDir, ".calcite", "assistant", "threads", threadId, "goal.json");
    }
    assertSafeId(graphId, "graphId");
    return join(this.workspaceDir, ".calcite", "graphs", graphId, "assistant", "threads", threadId, "goal.json");
  }

  read(graphId: string, threadId: string): AssistantGoalState | null {
    const file = this.goalFilePath(graphId, threadId);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as AssistantGoalState;
      if (!parsed || typeof parsed.goalId !== "string" || !Array.isArray(parsed.steps)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  write(state: AssistantGoalState): AssistantGoalState {
    const file = this.goalFilePath(state.graphId, state.threadId);
    mkdirSync(dirname(file), { recursive: true });
    const next: AssistantGoalState = { ...state, updatedAt: this.now() };
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    renameSync(tmp, file);
    return next;
  }

  /** 启动新的结构化 Goal 或只读 Plan，并将上一条非空大目标安全归档至 history[]。 */
  startEntry(input: {
    graphId: string;
    threadId: string;
    kind: AssistantGoalKind;
    objective: string;
    maxRounds: number;
    status?: AssistantGoalStatus;
    plans?: AssistantGoalPlan[];
    steps?: AssistantGoalStep[];
  }): AssistantGoalState {
    const existing = this.read(input.graphId, input.threadId);
    const history = appendArchiveHistory(existing);
    const ts = this.now();
    const plans = input.plans?.map((p) => {
      const pSteps = p.steps.map((s) => ({ ...s }));
      return { ...p, status: derivePlanStatus(pSteps, p.status), steps: pSteps };
    });
    const steps = plans && plans.length > 0 ? flattenPlansToSteps(plans) : (input.steps ? input.steps.map((s) => ({ ...s })) : []);
    return this.write({
      goalId: `${input.kind}_${randomUUID().slice(0, 8)}`,
      graphId: input.graphId,
      threadId: input.threadId,
      kind: input.kind,
      objective: input.objective,
      status: input.status ?? (input.kind === "plan" ? "planning" : "running"),
      round: 1,
      maxRounds: Math.max(1, input.maxRounds),
      ...(plans && plans.length > 0 ? { plans } : {}),
      steps,
      startedAt: ts,
      updatedAt: ts,
      ...(history.length > 0 ? { history } : {}),
    });
  }

  control(
    graphId: string,
    threadId: string,
    action: "pause" | "resume" | "stop" | "clear" | "approve",
  ): AssistantGoalState | null {
    const file = this.goalFilePath(graphId, threadId);
    if (action === "clear") {
      if (existsSync(file)) rmSync(file, { force: true });
      return null;
    }
    const existing = this.read(graphId, threadId);
    if (!existing) return null;
    if (action === "approve") {
      return this.write({
        ...existing,
        kind: "goal",
        status: "running",
        round: 1,
        maxRounds: Math.max(4, existing.maxRounds || 4),
        summary: undefined,
      });
    }
    const nextStatus: AssistantGoalStatus =
      action === "pause" ? "paused" : action === "stop" ? "stopped" : "running";
    return this.write({ ...existing, status: nextStatus });
  }
}

const StepParamSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  title: Type.Optional(Type.String({ minLength: 1, description: "新建步骤必填；原地更新已有步骤状态时可省略，自动继承原标题" })),
  status: Type.Union([
    Type.Literal("pending"),
    Type.Literal("in_progress"),
    Type.Literal("done"),
    Type.Literal("failed"),
    Type.Literal("skipped"),
  ]),
  note: Type.Optional(Type.String({ description: "该步骤的具体行动指向、产物路径或验证证据" })),
});

const PlanParamSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  title: Type.Optional(
    Type.String({ minLength: 1, description: "Level 2 阶段计划标题（新建 Plan 必填；原地更新已有 Plan 状态时可省略，自动继承原标题）" }),
  ),
  outcome: Type.Optional(Type.String({ description: "该阶段目标的交付判据或方向说明" })),
  status: Type.Optional(
    Type.Union([
      Type.Literal("pending"),
      Type.Literal("in_progress"),
      Type.Literal("done"),
      Type.Literal("failed"),
      Type.Literal("skipped"),
    ]),
  ),
  steps: Type.Array(StepParamSchema, { minItems: 1, maxItems: 8 }),
});

export function createUpdateGoalChecklistTool(opts: {
  store: AssistantGoalStore;
  graphId: string;
  threadId: string;
  objective: string;
  maxRounds: number;
  defaultKind?: AssistantGoalKind;
  forcePlanMode?: boolean;
  now?: () => number;
}): ToolDefinition {
  const now = opts.now ?? (() => Date.now());
  return defineTool({
    name: "update_goal_checklist",
    label: "更新 Goal → Plan → Step 三级分解",
    description:
      "维护「Goal（大方向）→ Plan（阶段规划）→ Step（可执行原子步骤）」三级行为分解树：理解用户真实目标后，优先传 `goal` + `plans`（每个 Plan 细分为多个 Step，日常推进时 Plan 无需用户逐段插手，自动随 Step 完成汇总进度）；也支持增量传 `steps` 原地更新状态。简单闲聊/问答/追问绝不调用此工具。",
    parameters: Type.Object({
      mode: Type.Optional(
        Type.Union([Type.Literal("plan"), Type.Literal("goal")], {
          description: "goal=默认执行/常态多步推进态（Plan 随 Step 自动推进）；plan=仅只读预规划态（暂不改动代码/画布）",
        }),
      ),
      goal: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Level 1 大目标：由你理解用户真实诉求后归纳的大方向（非照抄用户原话；纠偏时同步修正）",
        }),
      ),
      objective: Type.Optional(
        Type.String({
          minLength: 1,
          description: "goal 字段的兼容别名（Level 1 大目标）",
        }),
      ),
      planDoc: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "计划书或需求解析说明（Markdown 文本：背景、用户真实需求拆解、技术/画布路线、验收标准与风险）；/plan 必写计划书，/goal 创建 Plan 表时也应写清需求解析说明",
        }),
      ),
      analysis: Type.Optional(
        Type.String({
          minLength: 1,
          description: "planDoc 字段的兼容别名（需求解析说明）",
        }),
      ),
      newGoal: Type.Optional(
        Type.Boolean({
          description: "仅当用户明确切换到全新的独立大目标时置 true（自动归档上一大目标）；同一大目标内的纠偏/细化勿置 true",
        }),
      ),
      plans: Type.Optional(
        Type.Array(PlanParamSchema, {
          minItems: 1,
          maxItems: 8,
          description: "Level 2 阶段计划数组，每项包含若干 Level 3 可执行 steps（推荐优先使用以构成完整三级行为分解）",
        }),
      ),
      steps: Type.Optional(
        Type.Array(StepParamSchema, {
          minItems: 1,
          maxItems: 16,
          description: "可选：扁平步骤更新（若当前已存在 plans 树，会按 step.id 原地同步对应步骤并重算 Plan 状态）",
        }),
      ),
      complete: Type.Optional(Type.Boolean({ description: "仅在 mode='goal' 且所有关键 Plan/Step 均已真实验证通过后置 true" })),
      summary: Type.Optional(Type.String({ description: "当前阶段进展、方案要点或最终验收摘要" })),
    }),
    async execute(_id, params) {
      const hasPlansInput = Array.isArray(params.plans) && params.plans.length > 0;
      const hasStepsInput = Array.isArray(params.steps) && params.steps.length > 0;
      if (!hasPlansInput && !hasStepsInput) {
        return {
          content: [
            {
              type: "text" as const,
              text: "ERROR: 必须提供 plans（推荐：Goal→Plan→Step 三级结构）或 steps（至少 1 项）。",
            },
          ],
          details: {},
          isError: true,
        };
      }

      const rawExisting = opts.store.read(opts.graphId, opts.threadId);
      const switchingNewGoal = params.newGoal === true && rawExisting !== null;
      const history = switchingNewGoal
        ? appendArchiveHistory(rawExisting)
        : (rawExisting?.history ?? []);
      const existing = switchingNewGoal ? null : rawExisting;

      const effectiveKind: AssistantGoalKind = opts.forcePlanMode
        ? "plan"
        : (params.mode ?? existing?.kind ?? opts.defaultKind ?? "goal");
      const sanitizeStepStatus = (st: AssistantGoalStepStatus): AssistantGoalStepStatus =>
        opts.forcePlanMode && st === "done" ? "pending" : st;

      let nextPlans: AssistantGoalPlan[] | undefined;
      let nextSteps: AssistantGoalStep[];
      const existingPlanById = new Map<string, AssistantGoalPlan>();
      const existingStepById = new Map<string, AssistantGoalStep>();
      for (const ep of existing?.plans ?? []) {
        existingPlanById.set(ep.id, ep);
        for (const es of ep.steps) existingStepById.set(es.id, es);
      }
      for (const es of existing?.steps ?? []) {
        if (!existingStepById.has(es.id)) existingStepById.set(es.id, es);
      }

      if (hasPlansInput) {
        const missingTitlePlans: string[] = [];
        nextPlans = params.plans!.map((p) => {
          const prevPlan = existingPlanById.get(p.id);
          const resolvedTitle = p.title?.trim() || prevPlan?.title || "";
          if (!resolvedTitle) missingTitlePlans.push(p.id);
          const pSteps: AssistantGoalStep[] = p.steps.map((s) => {
            const prevStep = existingStepById.get(s.id);
            const resolvedStepTitle = s.title?.trim() || prevStep?.title || s.id;
            const resolvedNote = s.note !== undefined ? s.note : prevStep?.note;
            return {
              id: s.id,
              title: resolvedStepTitle,
              status: sanitizeStepStatus(s.status),
              ...(resolvedNote ? { note: resolvedNote } : {}),
            };
          });
          const resolvedOutcome = p.outcome !== undefined ? p.outcome : prevPlan?.outcome;
          return {
            id: p.id,
            title: resolvedTitle || p.id,
            ...(resolvedOutcome ? { outcome: resolvedOutcome } : {}),
            status: derivePlanStatus(pSteps, opts.forcePlanMode ? "pending" : (p.status ?? prevPlan?.status ?? "pending")),
            steps: pSteps,
          };
        });
        if (missingTitlePlans.length > 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `ERROR: 新建阶段计划必须提供非空 title（缺失项：${missingTitlePlans.join(", ")}；仅更新已有 plan.id 时可省略 title 自动继承原标题）。`,
              },
            ],
            details: {},
            isError: true,
          };
        }
        nextSteps = flattenPlansToSteps(nextPlans);
      } else {
        const incomingSteps: AssistantGoalStep[] = params.steps!.map((s) => {
          const prevStep = existingStepById.get(s.id);
          const resolvedNote = s.note !== undefined ? s.note : prevStep?.note;
          return {
            id: s.id,
            title: s.title?.trim() || prevStep?.title || s.id,
            status: sanitizeStepStatus(s.status),
            ...(resolvedNote ? { note: resolvedNote } : {}),
          };
        });
        if (existing?.plans && existing.plans.length > 0) {
          // 保留既有三级树结构：按 step.id 原地更新状态/标题/备注，未命中的追加到最后一个 Plan
          const incomingById = new Map(incomingSteps.map((s) => [s.id, s]));
          const matchedIds = new Set<string>();
          nextPlans = existing.plans.map((p) => {
            const updatedSteps = p.steps.map((oldStep) => {
              const patch = incomingById.get(oldStep.id);
              if (!patch) return { ...oldStep };
              matchedIds.add(oldStep.id);
              return { ...patch };
            });
            return { ...p, status: derivePlanStatus(updatedSteps, p.status), steps: updatedSteps };
          });
          const unmatched = incomingSteps.filter((s) => !matchedIds.has(s.id));
          if (unmatched.length > 0 && nextPlans.length > 0) {
            const last = nextPlans[nextPlans.length - 1]!;
            const mergedSteps = [...last.steps, ...unmatched];
            nextPlans[nextPlans.length - 1] = {
              ...last,
              steps: mergedSteps,
              status: derivePlanStatus(mergedSteps, last.status),
            };
          }
          nextSteps = flattenPlansToSteps(nextPlans);
        } else {
          nextSteps = incomingSteps;
        }
      }

      let status: AssistantGoalStatus;
      if (effectiveKind === "plan") {
        status = "awaiting_approval";
      } else {
        const hasDone = nextSteps.some((s) => s.status === "done");
        const allDone =
          nextSteps.length > 0 &&
          hasDone &&
          nextSteps.every((s) => s.status === "done" || s.status === "skipped");
        if (params.complete === false) {
          status = "running";
        } else if (params.complete === true || allDone) {
          status = "completed";
        } else if (existing?.status === "paused" || existing?.status === "stopped") {
          status = existing.status;
        } else {
          status = "running";
        }
      }

      const nextObjective =
        params.goal?.trim() || params.objective?.trim() || existing?.objective || opts.objective;
      const nextPlanDoc =
        params.planDoc?.trim() || params.analysis?.trim() || existing?.planDoc;
      const saved = opts.store.write({
        goalId: existing?.goalId ?? `${effectiveKind}_${randomUUID().slice(0, 8)}`,
        graphId: opts.graphId,
        threadId: opts.threadId,
        kind: effectiveKind,
        objective: nextObjective,
        ...(nextPlanDoc ? { planDoc: nextPlanDoc } : {}),
        status,
        round: existing?.round ?? 1,
        maxRounds: existing?.maxRounds ?? opts.maxRounds,
        ...(nextPlans && nextPlans.length > 0 ? { plans: nextPlans } : {}),
        steps: nextSteps,
        ...(existing?.waiting ? { waiting: existing.waiting } : {}),
        ...(existing?.lastWakeup ? { lastWakeup: existing.lastWakeup } : {}),
        startedAt: existing?.startedAt ?? now(),
        updatedAt: now(),
        ...(params.summary ? { summary: params.summary } : existing?.summary ? { summary: existing.summary } : {}),
        ...(history.length > 0 ? { history } : {}),
      });

      const doneSteps = saved.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
      const plansCount = saved.plans?.length ?? 0;
      const donePlans = (saved.plans ?? []).filter((p) => p.status === "done" || p.status === "skipped").length;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              goalId: saved.goalId,
              kind: saved.kind ?? effectiveKind,
              goal: saved.objective,
              status: saved.status,
              round: saved.round,
              maxRounds: saved.maxRounds,
              ...(plansCount > 0 ? { planProgress: `${donePlans}/${plansCount}` } : {}),
              progress: `${doneSteps}/${saved.steps.length}`,
            }),
          },
        ],
        details: {},
      };
    },
  });
}

/** 生成注入到回合上下文信封（`<turn_context>`）的当前三级 Goal → Plan → Step 树摘要，避免跨回合失忆。 */
export function formatActiveGoalContextForTurn(state: AssistantGoalState): string {
  const kind = state.kind ?? "goal";
  const kindLabel = kind === "plan" ? "只读预规划（/plan）" : "活跃三级目标树（Goal → Plan → Step）";
  const statusMap: Record<AssistantGoalStatus, string> = {
    planning: "规划中",
    awaiting_approval: "待确认（只读规划）",
    running: "推进中",
    waiting: "多头 Hook 监听等待中",
    completed: "已达标完成",
    paused: "已暂停待续",
    stopped: "已停止",
    failed: "执行异常",
  };
  let treeLines: string;
  if (state.plans && state.plans.length > 0) {
    treeLines = state.plans
      .map((plan, idx) => {
        const pDone = plan.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
        const head = `  Plan ${idx + 1} [${plan.status}] ${plan.id}: ${plan.title} (${pDone}/${plan.steps.length})${plan.outcome ? ` — ${plan.outcome}` : ""}`;
        const children = plan.steps
          .map((s) => `    - [${s.status}] ${s.id}: ${s.title}${s.note ? `（${s.note}）` : ""}`)
          .join("\n");
        return children ? `${head}\n${children}` : head;
      })
      .join("\n");
  } else if (state.steps.length > 0) {
    treeLines = state.steps
      .map((s) => `  - [${s.status}] ${s.id}: ${s.title}${s.note ? `（${s.note}）` : ""}`)
      .join("\n");
  } else {
    treeLines = "  （尚未拆解 Plan 与 Step）";
  }

  const planDocClipped = state.planDoc?.trim()
    ? state.planDoc.trim().length > 600
      ? `${state.planDoc.trim().slice(0, 600)}…`
      : state.planDoc.trim()
    : "";

  return [
    `当前会话 ${kindLabel}（状态：${statusMap[state.status]}${kind === "goal" ? ` · 第 ${state.round}/${state.maxRounds} 轮` : ""}）：`,
    `Level 1 · Goal 大方向：${state.objective}`,
    ...(planDocClipped ? [`需求解析 / 计划书摘录：\n${planDocClipped}`] : []),
    `Level 2 Plan → Level 3 Step 分解：\n${treeLines}`,
    ...(state.lastWakeup ? [`最近一次等待唤醒：${state.lastWakeup.summary}`] : []),
    `行动对齐纪律：`,
    kind === "plan"
      ? `- 当前为只读 /plan：若用户给出调整意见请继续用 \`update_goal_checklist(mode="plan", plans=[...])\` 修订三级分解；若用户确认开干（或直接要求开始做）即刻切到 \`mode="goal"\` 按 Plan → Step 逐项推进。`
      : `- 你的实际工具调用与子智能体委派必须锚定到当前推进中的 Plan → Step，每推进完一步实时调用 \`update_goal_checklist\` 同步进度（Plan 不需等用户逐段插手，可顺次推进）；若用户纠偏、指错或补充方向，请原地修正当前 Goal/Plan/Step（置 \`complete=false\`），绝不把纠偏句子当成已完成的独立目标；仅当切换到全新独立大目标时才传 \`newGoal=true\`。`,
  ].join("\n");
}

function looksLikeAwaitingUserInput(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/[？?]\s*$/.test(trimmed)) return true;
  return /(?:请确认|请选择|请告诉我|能否明确|你希望|你想做哪种|等待你的确认|待你确认)/.test(trimmed);
}

function formatRemainingHierarchy(state: AssistantGoalState): string {
  if (state.plans && state.plans.length > 0) {
    const blocks: string[] = [];
    for (let i = 0; i < state.plans.length; i += 1) {
      const plan = state.plans[i]!;
      const pendingSteps = plan.steps.filter((st) => st.status !== "done" && st.status !== "skipped");
      if (pendingSteps.length === 0) continue;
      blocks.push(
        `Plan ${i + 1} [${plan.status}] ${plan.id}: ${plan.title}\n` +
          pendingSteps.map((st) => `  - [${st.status}] ${st.id}: ${st.title}${st.note ? ` (${st.note})` : ""}`).join("\n"),
      );
    }
    return blocks.join("\n");
  }
  return state.steps
    .filter((st) => st.status !== "done" && st.status !== "skipped")
    .map((st) => `- [${st.status}] ${st.id}: ${st.title}${st.note ? ` (${st.note})` : ""}`)
    .join("\n");
}

/**
 * 在主会话首轮结束后接管 `/goal` 多轮自主续跑与验收核查：
 * - 若当前为只读 Plan、用户中止、人工暂停、已发出澄清询问、或全部 Plan→Step 均已验证完成 / 文本含 `[GOAL_COMPLETE]`，立即收敛停止；
 * - 否则按 Plan → Step 顺序推进至下一轮（上限 `maxRounds`），将实际动作与大目标持续连接。
 */
export async function runGoalAutonomousContinuation(opts: {
  store: AssistantGoalStore;
  graphId: string;
  threadId: string;
  objective: string;
  maxRounds: number;
  session: CopilotSession;
  signal: AbortSignal;
  hasClarification?: () => boolean;
  onRoundBanner?: (bannerText: string) => void;
  now?: () => number;
}): Promise<AssistantGoalState> {
  const now = opts.now ?? (() => Date.now());
  let state =
    opts.store.read(opts.graphId, opts.threadId) ??
    opts.store.write({
      goalId: `goal_${randomUUID().slice(0, 8)}`,
      graphId: opts.graphId,
      threadId: opts.threadId,
      kind: "goal",
      objective: opts.objective,
      status: "running",
      round: 1,
      maxRounds: opts.maxRounds,
      steps: [],
      startedAt: now(),
      updatedAt: now(),
    });

  if (state.kind === "plan" || state.status === "planning" || state.status === "awaiting_approval") {
    return state;
  }

  const isFinished = (s: AssistantGoalState, latestText: string): boolean => {
    if (s.status === "completed" || s.status === "paused" || s.status === "stopped") return true;
    if (
      s.steps.length > 0 &&
      s.steps.some((st) => st.status === "done") &&
      s.steps.every((st) => st.status === "done" || st.status === "skipped")
    ) {
      return true;
    }
    if (/\[GOAL_COMPLETE\]/i.test(latestText)) return true;
    return false;
  };

  let latestText = opts.session.getLastAssistantText() ?? "";
  if (opts.hasClarification?.()) {
    return opts.store.write({
      ...state,
      status: "paused",
      summary: state.summary || "已向你发起澄清确认，等你回复后再继续推进。",
    });
  }
  if (state.steps.length === 0 && !/\[GOAL_COMPLETE\]/i.test(latestText) && looksLikeAwaitingUserInput(latestText)) {
    return opts.store.write({
      ...state,
      status: "paused",
      summary: state.summary || "需要你先确认大方向或需求范围，回复后继续按 Plan → Step 推进。",
    });
  }

  for (let round = 2; round <= opts.maxRounds; round += 1) {
    if (opts.signal.aborted) {
      const latest = opts.store.read(opts.graphId, opts.threadId) ?? state;
      return latest.status === "paused" ? latest : opts.store.write({ ...latest, status: "stopped" });
    }
    state = opts.store.read(opts.graphId, opts.threadId) ?? state;
    if (state.kind === "plan" || state.status === "awaiting_approval") return state;
    if (isFinished(state, latestText)) {
      if (state.status === "running") {
        state = opts.store.write({ ...state, status: "completed" });
      }
      return state;
    }

    state = opts.store.write({ ...state, round, status: "running" });
    const remaining = formatRemainingHierarchy(state);

    opts.onRoundBanner?.(`\n\n---\n> **自治目标推进 · 第 ${round}/${opts.maxRounds} 轮**\n\n`);
    const followUp = [
      `[自治目标防停滞续跑 · 第 ${round}/${opts.maxRounds} 轮]`,
      `Level 1 · Goal 大方向：${state.objective}`,
      remaining
        ? `尚未完成的 Plan → Step：\n${remaining}`
        : "请先调用 `update_goal_checklist` 写清需求解析说明（planDoc）并建立多组 Plan 表与下属 Step，然后开始落实。",
      ``,
      `请继续沿未完成的 Plan → Step 顺次推进执行并运行真实验证（Plan 间无需停等用户插手）。若当前正依赖异步产线试跑、子智能体、文件落盘、终端构建或本机服务就绪，请用 \`register_wait_hook\` + \`wait_for_hooks\` 多头监听进入受控等待态（条件命中立刻提前唤醒），不要放弃或空转；全部验证通过后置 \`complete=true\` 并在答复末尾标注 [GOAL_COMPLETE]。`,
    ].join("\n");

    await opts.session.run(followUp);
    latestText = opts.session.getLastAssistantText() ?? "";
    state = opts.store.read(opts.graphId, opts.threadId) ?? state;
    if (opts.hasClarification?.()) {
      return opts.store.write({
        ...state,
        status: "paused",
        summary: state.summary || "已向你发起澄清确认，等你回复后再继续推进。",
      });
    }
  }

  if (opts.signal.aborted) {
    const latest = opts.store.read(opts.graphId, opts.threadId) ?? state;
    return latest.status === "paused" ? latest : opts.store.write({ ...latest, status: "stopped" });
  }
  const doneNow = isFinished(state, latestText);
  return opts.store.write({
    ...state,
    status: doneNow ? "completed" : "paused",
    ...(doneNow ? {} : { summary: state.summary || `已完成 ${opts.maxRounds} 轮推进，仍有待确认项，可点击继续推进。` }),
  });
}
