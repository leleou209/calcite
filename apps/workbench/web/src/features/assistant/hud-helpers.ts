/**
 * U06 assistant —— 权限档位元数据、会话指标、Goal/Plan 历史、变更记录与模型分组/解析。
 *
 * 从 lib/assistant-hud-logic.ts 拆分而来（U06 · AG-06）。
 */
import type {
  AssistantMessage,
  AssistantPart,
  AssistantPermissionTier,
} from "../../api/transport.ts";
import type {
  CopilotProposal,
  ModelCatalogItem,
  ProviderSummary,
  RunEfficiencyMetrics,
  Topology,
} from "../../types.ts";
import { filterLoadedModels } from "../../components/wave3-ui-logic.ts";
import { buildModelClassMap, compareModelsByClassification } from "../../lib/model-class-view.ts";
import {
  resolveModelSpecialCategory,
  type ModelSettingsPrefsSnapshot,
} from "../../lib/model-settings-prefs.ts";
import type { AssistantGoalStatusView, AssistantGoalView } from "./assistant-agents-api.ts";
import {
  buildProposalEffectPreview,
  summarizeToolWave,
  type AssistantToolPart,
} from "./proposal-wave-helpers.ts";

export type AssistantTierIconName = "eye" | "shield" | "zap" | "rocket" | "network";

export interface AssistantPermissionTierMeta {
  id: AssistantPermissionTier;
  code: string;
  label: string;
  labelEn: string;
  testId: string;
  icon: AssistantTierIconName;
  tone: "muted" | "accent" | "warn" | "danger" | "governance";
  title: string;
  titleEn: string;
  banner: string;
  bannerEn: string;
}

export const ASSISTANT_PERMISSION_TIERS: ReadonlyArray<AssistantPermissionTierMeta> = [
  {
    id: "readonly",
    code: "read",
    label: "只读",
    labelEn: "Read-only",
    testId: "assistant-tier-readonly",
    icon: "eye",
    tone: "muted",
    title: "只读顾问：仅查阅、诊断与给提案，绝不改图或发起运行",
    titleEn: "Read-only advisor: inspect, diagnose, and submit proposals without editing the graph or starting runs",
    banner: "只读顾问模式 · 仅查阅诊断与提交提案，不改图或发起运行",
    bannerEn: "Read-only mode · Inspect, diagnose, and propose only — no edits or runs",
  },
  {
    id: "copilot",
    code: "byhelp",
    label: "副驾驶",
    labelEn: "Copilot",
    testId: "assistant-tier-copilot",
    icon: "shield",
    tone: "accent",
    title: "半自动副驾驶（推荐）：草稿改图、排版与试跑，关键操作需你确认",
    titleEn: "Copilot (Recommended): draft edits, layout, and trial runs with confirmation for key actions",
    banner: "副驾驶模式 · 草稿改图与关键操作需你确认",
    bannerEn: "Copilot mode · Key edits and actions require your confirmation",
  },
  {
    id: "autonomous",
    code: "auto",
    label: "自主",
    labelEn: "Autonomous",
    testId: "assistant-tier-autonomous",
    icon: "zap",
    tone: "warn",
    title: "自主实验模式：在预算上限内自动试跑与迭代修复，不污染正式产物",
    titleEn: "Autonomous lab mode: iterate trial runs and fixes within budget without touching production artifacts",
    banner: "自主实验模式 · 试跑仅写试跑记录，预算上限 $5",
    bannerEn: "Autonomous mode · Trial runs only, $5 budget cap",
  },
  {
    id: "bypass",
    code: "bypass",
    label: "全自主",
    labelEn: "Bypass",
    testId: "assistant-tier-bypass",
    icon: "rocket",
    tone: "danger",
    title: "全自主免确认模式：端到端直写改图、试跑、资产管理与审批流转（仍受受控工具白名单约束）",
    titleEn: "Full autonomous bypass: auto-executes edits, runs, assets, and approvals without prompts (still sandboxed to domain tools)",
    banner: "全自主模式 · 免确认直写与端到端流转，请留意画布变更",
    bannerEn: "Full autonomous mode · Auto-applies edits & approvals without prompts",
  },
  {
    id: "autorder",
    code: "autorder",
    label: "监督扩散",
    labelEn: "Supervision",
    testId: "assistant-tier-autorder",
    icon: "network",
    tone: "governance",
    title: "监督扩散模式：助手作为根协调者开单委派指挥官、审核组织提案与签收验收报告",
    titleEn: "Supervision diffusion mode: root coordinator issuing governance orders, delegating commanders, and signing acceptance",
    banner: "监督扩散模式 · 自动挂载治理根工具组，通过任务单与效果通道扩散建图",
    bannerEn: "Supervision diffusion · Root governance tools active for order delegation & org proposals",
  },
];

export function getAssistantTierMeta(tier: AssistantPermissionTier): AssistantPermissionTierMeta {
  return ASSISTANT_PERMISSION_TIERS.find((item) => item.id === tier) ?? ASSISTANT_PERMISSION_TIERS[1]!;
}

export interface AssistantSessionMetrics {
  messageCount: number;
  userMessageCount: number;
  assistantMessageCount: number;
  estimatedContextChars: number;
  estimatedContextTokens: number;
  cacheHitRate: number | null;
  startedAt: number | null;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

export function computeAssistantSessionMetrics(input: {
  messages: readonly AssistantMessage[];
  liveContent?: string;
  liveThinking?: string;
  threadCreatedAt?: number | null;
  runEfficiency?: RunEfficiencyMetrics | null;
  runNodes?: ReadonlyArray<{ status?: string }> | null;
}): AssistantSessionMetrics {
  let userCount = 0;
  let assistantCount = 0;
  let chars = 0;
  let tokens = 0;

  for (const m of input.messages) {
    if (m.role === "user") userCount += 1;
    else assistantCount += 1;
    const text = [m.content, m.thinking ?? ""].join("\n");
    chars += text.length;
    tokens += estimateTextTokens(text);
    if (m.parts) {
      for (const p of m.parts) {
        if (p.type === "tool") {
          const t = `${p.tool} ${p.summary ?? ""}`;
          chars += t.length;
          tokens += estimateTextTokens(t);
        }
      }
    }
  }

  if (input.liveContent) {
    chars += input.liveContent.length;
    tokens += estimateTextTokens(input.liveContent);
  }
  if (input.liveThinking) {
    chars += input.liveThinking.length;
    tokens += estimateTextTokens(input.liveThinking);
  }

  const startedAt =
    (typeof input.threadCreatedAt === "number" && input.threadCreatedAt > 0
      ? input.threadCreatedAt
      : input.messages[0]?.createdAt) ?? null;

  const rawRate = input.runEfficiency?.cacheReadRatio;
  let cacheHitRate: number | null =
    typeof rawRate === "number" && Number.isFinite(rawRate) ? Math.max(0, Math.min(1, rawRate)) : null;
  if (cacheHitRate === null && input.runNodes && input.runNodes.length > 0) {
    const cached = input.runNodes.filter((n) => n.status === "cached").length;
    cacheHitRate = cached / input.runNodes.length;
  }

  return {
    messageCount: input.messages.length,
    userMessageCount: userCount,
    assistantMessageCount: assistantCount,
    estimatedContextChars: chars,
    estimatedContextTokens: tokens,
    cacheHitRate,
    startedAt,
  };
}

export interface AssistantGoalItem {
  id: string;
  kind: "goal" | "plan" | "step" | "order";
  text: string;
  status: "done" | "active" | "pending" | "failed";
  badge?: string;
  planTitle?: string;
  at: number;
}

export interface AssistantGoalTreeStep {
  id: string;
  title: string;
  status: "done" | "active" | "pending" | "failed";
  note?: string;
}

export interface AssistantGoalTreePlan {
  id: string;
  title: string;
  outcome?: string;
  status: "done" | "active" | "pending" | "failed";
  doneCount: number;
  totalCount: number;
  steps: AssistantGoalTreeStep[];
}

export interface AssistantGoalActiveSummary {
  goalId: string;
  kind: "goal" | "plan";
  objective: string;
  planDoc?: string;
  status: AssistantGoalStatusView;
  round: number;
  maxRounds: number;
  planDoneCount: number;
  planTotalCount: number;
  doneCount: number;
  totalCount: number;
  plans: AssistantGoalTreePlan[];
  flatSteps: AssistantGoalTreeStep[];
  waitingReason?: string;
  waitingHookCount?: number;
}

export interface AssistantGoalHistory {
  latest: AssistantGoalItem | null;
  activeSummary: AssistantGoalActiveSummary | null;
  /** 历史归档的大目标、回退斜杠记录与治理单（不含活跃树内部的展开项）。 */
  historyItems: AssistantGoalItem[];
  items: AssistantGoalItem[];
  doneCount: number;
  totalCount: number;
}

const PLAN_TOOLS = new Set(["governance_start", "governance_plan", "governance_delegate", "governance_report"]);
const EXPLICIT_SLASH_GOAL_PLAN_RE = /^\/(goal|plan|mission)(?:\s+([\s\S]*))?$/i;

function clipGoalText(raw: string, maxLen = 72): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function mapGoalStateStatus(status: AssistantGoalStatusView): AssistantGoalItem["status"] {
  if (status === "completed") return "done";
  if (status === "running" || status === "planning" || status === "waiting") return "active";
  if (status === "failed") return "failed";
  return "pending";
}

function mapStepStatus(status: "pending" | "in_progress" | "done" | "failed" | "skipped"): AssistantGoalItem["status"] {
  if (status === "done" || status === "skipped") return "done";
  if (status === "in_progress") return "active";
  if (status === "failed") return "failed";
  return "pending";
}

/**
 * 汇总当前会话真实的三级「Goal → Plan → Step」结构化目标树与治理历史：
 * - 优先以持久化 `<threadDir>/goal.json`（含 `plans[] → steps[]` 与 `history[]`）为唯一真相源；
 * - 严禁把普通对话、追问、吐槽或报错反馈误判为已完成目标；
 * - 仅在消息历史中回补显式 `/goal` · `/plan` · `/mission` 指令、`update_goal_checklist` 工具调用与 `governance_*` 治理单。
 */
export function extractAssistantGoalHistory(
  messages: readonly AssistantMessage[],
  liveParts?: readonly AssistantPart[],
  activeGoal?: AssistantGoalView | null,
): AssistantGoalHistory {
  const items: AssistantGoalItem[] = [];
  const historyItems: AssistantGoalItem[] = [];
  const seenObjectives = new Set<string>();
  const normKey = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

  let activeSummary: AssistantGoalActiveSummary | null = null;
  const hasStructuredActiveSteps = Boolean(
    activeGoal && ((activeGoal.plans && activeGoal.plans.length > 0) || activeGoal.steps.length > 0),
  );

  if (activeGoal) {
    for (const archived of activeGoal.history ?? []) {
      const key = normKey(archived.objective);
      if (key) seenObjectives.add(key);
      const badgeParts = [archived.kind === "plan" ? "Plan" : "Goal"];
      if (archived.planTotalCount && archived.planTotalCount > 0) {
        badgeParts.push(`P${archived.planDoneCount ?? 0}/${archived.planTotalCount}`);
      }
      if (archived.totalCount > 0) {
        badgeParts.push(`S${archived.doneCount}/${archived.totalCount}`);
      }
      const row: AssistantGoalItem = {
        id: `archive-${archived.goalId}`,
        kind: archived.kind,
        text: clipGoalText(archived.objective),
        status: mapGoalStateStatus(archived.status),
        badge: badgeParts.join(" · "),
        at: archived.updatedAt || archived.startedAt,
      };
      items.push(row);
      historyItems.push(row);
    }

    const activeKind =
      (activeGoal.kind ?? "goal") === "plan" ||
      activeGoal.status === "planning" ||
      activeGoal.status === "awaiting_approval"
        ? "plan"
        : "goal";

    const rawPlans = activeGoal.plans ?? [];
    const treePlans: AssistantGoalTreePlan[] = rawPlans.map((p) => {
      const mappedSteps: AssistantGoalTreeStep[] = p.steps.map((st) => ({
        id: st.id,
        title: clipGoalText(st.title, 84),
        status: mapStepStatus(st.status),
        ...(st.note ? { note: clipGoalText(st.note, 64) } : {}),
      }));
      const pDone = mappedSteps.filter((st) => st.status === "done").length;
      return {
        id: p.id,
        title: clipGoalText(p.title, 72),
        ...(p.outcome ? { outcome: clipGoalText(p.outcome, 80) } : {}),
        status: mapStepStatus(p.status),
        doneCount: pDone,
        totalCount: mappedSteps.length,
        steps: mappedSteps,
      };
    });

    const flatSteps: AssistantGoalTreeStep[] =
      treePlans.length > 0
        ? treePlans.flatMap((p) => p.steps)
        : activeGoal.steps.map((st) => ({
            id: st.id,
            title: clipGoalText(st.title, 84),
            status: mapStepStatus(st.status),
            ...(st.note ? { note: clipGoalText(st.note, 64) } : {}),
          }));
    const activeDone = flatSteps.filter((s) => s.status === "done").length;
    const planDone = treePlans.filter((p) => p.status === "done").length;

    activeSummary = {
      goalId: activeGoal.goalId,
      kind: activeKind,
      objective: activeGoal.objective,
      ...(activeGoal.planDoc?.trim() ? { planDoc: activeGoal.planDoc.trim() } : {}),
      status: activeGoal.status,
      round: activeGoal.round,
      maxRounds: activeGoal.maxRounds,
      planDoneCount: planDone,
      planTotalCount: treePlans.length,
      doneCount: activeDone,
      totalCount: flatSteps.length,
      plans: treePlans,
      flatSteps,
      ...(activeGoal.waiting
        ? { waitingReason: activeGoal.waiting.reason, waitingHookCount: activeGoal.waiting.hooks.length }
        : {}),
    };
    const activeKey = normKey(activeGoal.objective);
    if (activeKey) seenObjectives.add(activeKey);

    if (treePlans.length > 0) {
      for (let pi = 0; pi < treePlans.length; pi += 1) {
        const plan = treePlans[pi]!;
        for (const st of plan.steps) {
          items.push({
            id: `active-step-${activeGoal.goalId}-${plan.id}-${st.id}`,
            kind: "step",
            text: st.title,
            status: st.status,
            badge: `P${pi + 1}`,
            planTitle: plan.title,
            at: activeGoal.updatedAt,
          });
        }
      }
    } else if (flatSteps.length > 0) {
      for (const st of flatSteps) {
        items.push({
          id: `active-step-${activeGoal.goalId}-${st.id}`,
          kind: "step",
          text: st.title,
          status: st.status,
          badge: activeKind === "plan" ? "Plan" : "Step",
          at: activeGoal.updatedAt,
        });
      }
    } else if (activeGoal.objective.trim()) {
      items.push({
        id: `active-${activeGoal.goalId}`,
        kind: activeKind,
        text: clipGoalText(activeGoal.objective),
        status: mapGoalStateStatus(activeGoal.status),
        badge: activeKind === "plan" ? "Plan" : "Goal",
        at: activeGoal.updatedAt,
      });
    }
  }

  let lastUserExplicitSlash: "goal" | "plan" | "mission" | null = null;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      const trimmed = msg.content.trim();
      const slashMatch = EXPLICIT_SLASH_GOAL_PLAN_RE.exec(trimmed);
      if (!slashMatch) {
        lastUserExplicitSlash = null;
        continue;
      }
      const cmd = slashMatch[1]!.toLowerCase() as "goal" | "plan" | "mission";
      lastUserExplicitSlash = cmd;
      const rawArg = (slashMatch[2] ?? "").replace(/--(?:max-)?rounds[=\s]+\d+/gi, "").trim();
      const firstLine = (rawArg || `/${cmd}`).split(/\r?\n/)[0]?.trim() ?? `/${cmd}`;
      const key = normKey(firstLine);
      if (key && seenObjectives.has(key)) continue;
      if (key) seenObjectives.add(key);

      const nextMsg = messages[i + 1];
      const nextAssistant = nextMsg && nextMsg.role === "assistant" ? nextMsg : null;
      const isLastMsg = i === messages.length - 1;
      let status: AssistantGoalItem["status"] = "pending";
      if (cmd === "plan") {
        status = isLastMsg ? "active" : "pending";
      } else if (cmd === "goal") {
        const goalCompleted = Boolean(
          nextAssistant &&
            !nextAssistant.error &&
            (/\[GOAL_COMPLETE\]/i.test(nextAssistant.content) ||
              (nextAssistant.parts ?? []).some(
                (p) =>
                  p.type === "tool" &&
                  p.tool === "update_goal_checklist" &&
                  !p.isError &&
                  /已完成|completed/i.test(p.summary ?? ""),
              )),
        );
        status = goalCompleted ? "done" : nextAssistant?.error ? "failed" : isLastMsg ? "active" : "pending";
      } else {
        status = nextAssistant?.error ? "failed" : "active";
      }

      const row: AssistantGoalItem = {
        id: `slash-${cmd}-${msg.id}`,
        kind: cmd === "mission" ? "order" : cmd,
        text: clipGoalText(firstLine),
        status,
        badge: cmd === "plan" ? "Plan" : cmd === "goal" ? "Goal" : "指挥部",
        at: msg.createdAt,
      };
      items.push(row);
      historyItems.push(row);
      continue;
    }

    if (lastUserExplicitSlash && lastUserExplicitSlash !== "mission" && !hasStructuredActiveSteps) {
      const lines = msg.content.split(/\r?\n/);
      let checkIdx = 0;
      for (const line of lines) {
        const m = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
        if (!m) continue;
        const checked = lastUserExplicitSlash === "goal" && m[1]!.toLowerCase() === "x";
        const label = m[2]!.trim();
        const row: AssistantGoalItem = {
          id: `plan-${msg.id}-${checkIdx++}`,
          kind: "step",
          text: clipGoalText(label),
          status: checked ? "done" : "pending",
          badge: lastUserExplicitSlash === "plan" ? "Plan" : "Step",
          at: msg.createdAt,
        };
        items.push(row);
        historyItems.push(row);
      }
    }
    lastUserExplicitSlash = null;

    for (const part of msg.parts ?? []) {
      if (part.type !== "tool") continue;
      if (PLAN_TOOLS.has(part.tool)) {
        const row: AssistantGoalItem = {
          id: `order-${part.callId}`,
          kind: "order",
          text: clipGoalText(part.summary || part.tool),
          status: part.isError ? "failed" : "done",
          badge: "治理",
          at: part.endedAt ?? part.startedAt ?? msg.createdAt,
        };
        items.push(row);
        historyItems.push(row);
      } else if (!activeGoal && part.tool === "update_goal_checklist") {
        const isPlanTool = /只读规划|Plan/i.test(part.summary ?? "") && !/三级目标树/.test(part.summary ?? "");
        const isDoneTool = !isPlanTool && /已完成|completed/i.test(part.summary ?? "");
        const row: AssistantGoalItem = {
          id: `checklist-${part.callId}`,
          kind: isPlanTool ? "plan" : "goal",
          text: clipGoalText(part.summary || "更新 Goal → Plan → Step"),
          status: part.isError ? "failed" : isDoneTool ? "done" : isPlanTool ? "pending" : "active",
          badge: isPlanTool ? "Plan" : "Goal",
          at: part.endedAt ?? part.startedAt ?? msg.createdAt,
        };
        items.push(row);
        historyItems.push(row);
      }
    }
  }

  for (const part of liveParts ?? []) {
    if (part.type !== "tool") continue;
    if (PLAN_TOOLS.has(part.tool)) {
      const row: AssistantGoalItem = {
        id: `live-order-${part.callId}`,
        kind: "order",
        text: clipGoalText(part.summary || part.tool),
        status: part.endedAt ? (part.isError ? "failed" : "done") : "active",
        badge: "治理",
        at: part.startedAt ?? Date.now(),
      };
      items.push(row);
      historyItems.push(row);
    } else if (!activeGoal && part.tool === "update_goal_checklist") {
      const row: AssistantGoalItem = {
        id: `live-checklist-${part.callId}`,
        kind: "goal",
        text: clipGoalText(part.summary || "更新 Goal → Plan → Step"),
        status: part.endedAt ? (part.isError ? "failed" : "active") : "active",
        badge: "Goal",
        at: part.startedAt ?? Date.now(),
      };
      items.push(row);
      historyItems.push(row);
    }
  }

  const doneCount = items.filter((item) => item.status === "done").length;
  return {
    latest: items.length > 0 ? items[items.length - 1]! : null,
    activeSummary,
    historyItems,
    items,
    doneCount,
    totalCount: items.length,
  };
}

export interface AssistantChangeRecord {
  id: string;
  kind: "proposal" | "mutation" | "governance";
  title: string;
  detail: string;
  status: "applied" | "pending" | "error";
  at: number;
}

export interface AssistantChangeHistory {
  latest: AssistantChangeRecord | null;
  items: AssistantChangeRecord[];
}

const CHANGE_TOOLS = new Set([
  "apply_proposal",
  "edit_chamber",
  "wrap_into_chamber",
  "arrange_layout",
  "control_node_state",
  "start_run",
  "start_chamber_test",
  "update_knowledge",
  "manage_workbench_assets",
  "manage_pending_gates",
  "governance_start",
  "governance_organize",
  "governance_delegate",
  "governance_decide",
  "governance_sign",
]);

export function extractAssistantChangeHistory(
  messages: readonly AssistantMessage[],
  liveParts?: readonly AssistantPart[],
  liveProposal?: CopilotProposal | null,
  topology?: Topology | null,
): AssistantChangeHistory {
  const items: AssistantChangeRecord[] = [];

  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    const changeParts = (msg.parts ?? []).filter(
      (p): p is AssistantToolPart => p.type === "tool" && CHANGE_TOOLS.has(p.tool),
    );
    if (changeParts.length > 0) {
      const wave = summarizeToolWave(changeParts);
      const isGov = changeParts.every((p) => p.tool.startsWith("governance_"));
      const first = changeParts[0]!;
      const last = changeParts[changeParts.length - 1]!;
      items.push({
        id: `chg-wave-${msg.id}`,
        kind: isGov ? "governance" : "mutation",
        title: changeParts.length === 1 ? first.tool : wave.summaryZh,
        detail: changeParts.length === 1 ? (first.summary || first.tool) : `${changeParts.length} 项变更操作 · ${last.summary || last.tool}`,
        status: wave.errorCount > 0 ? "error" : "applied",
        at: last.endedAt ?? last.startedAt ?? msg.createdAt,
      });
    }
    if (msg.proposal) {
      const effect = buildProposalEffectPreview(msg.proposal, topology);
      items.push({
        id: `prop-${msg.proposal.id}`,
        kind: "proposal",
        title: msg.proposal.summary?.trim() || `提案 ${msg.proposal.id}`,
        detail: msg.proposalApplied
          ? `${effect.headlineZh} · 已应用 v${msg.proposalApplied.version}`
          : `${effect.headlineZh} · 待确认`,
        status: msg.proposalApplied ? "applied" : "pending",
        at: msg.proposalApplied?.at ?? msg.createdAt,
      });
    }
  }

  const liveChanges = (liveParts ?? []).filter(
    (p): p is AssistantToolPart => p.type === "tool" && CHANGE_TOOLS.has(p.tool),
  );
  if (liveChanges.length > 0) {
    const wave = summarizeToolWave(liveChanges);
    const last = liveChanges[liveChanges.length - 1]!;
    items.push({
      id: `live-chg-wave-${last.callId}`,
      kind: liveChanges.every((p) => p.tool.startsWith("governance_")) ? "governance" : "mutation",
      title: liveChanges.length === 1 ? last.tool : wave.summaryZh,
      detail: last.summary || last.tool,
      status: wave.errorCount > 0 ? "error" : wave.runningTool ? "pending" : "applied",
      at: last.endedAt ?? last.startedAt ?? Date.now(),
    });
  }

  if (liveProposal) {
    const effect = buildProposalEffectPreview(liveProposal, topology);
    items.push({
      id: `live-prop-${liveProposal.id}`,
      kind: "proposal",
      title: liveProposal.summary?.trim() || `提案 ${liveProposal.id}`,
      detail: `${effect.headlineZh} · 待确认`,
      status: "pending",
      at: Date.now(),
    });
  }

  return {
    latest: items.length > 0 ? items[items.length - 1]! : null,
    items,
  };
}

export interface AssistantModelProviderGroup {
  providerId: string;
  providerName: string;
  models: ModelCatalogItem[];
}

export function groupSelectableAssistantModels(
  models: readonly ModelCatalogItem[],
  providers: readonly ProviderSummary[],
  prefs?: Pick<ModelSettingsPrefsSnapshot, "categoryOverrides"> | null,
): AssistantModelProviderGroup[] {
  const providerNameMap = new Map(providers.map((p) => [p.id, p.name] as const));
  const loaded = filterLoadedModels(models);
  const groups = new Map<string, AssistantModelProviderGroup>();

  for (const m of loaded) {
    if (resolveModelSpecialCategory(m.providerId, m.id, m.name, prefs) !== null) continue;
    let group = groups.get(m.providerId);
    if (!group) {
      group = {
        providerId: m.providerId,
        providerName: providerNameMap.get(m.providerId) ?? m.providerId,
        models: [],
      };
      groups.set(m.providerId, group);
    }
    group.models.push(m);
  }

  const classMap = buildModelClassMap(models);
  const compare = (a: ModelCatalogItem, b: ModelCatalogItem): number => compareModelsByClassification(a, b, classMap);
  for (const group of groups.values()) group.models.sort(compare);
  return [...groups.values()].sort((a, b) => {
    const best = compare(a.models[0]!, b.models[0]!);
    return best !== 0 ? best : a.providerName.localeCompare(b.providerName);
  });
}

export interface EffectiveAssistantModel {
  providerId: string;
  modelId: string;
  providerName: string;
  modelName: string;
}

export function resolveEffectiveAssistantModel(
  activeAssistantModel: { providerId: string; modelId: string } | null,
  selectableModelGroups: readonly AssistantModelProviderGroup[],
  models: readonly ModelCatalogItem[],
  providers: readonly ProviderSummary[],
): EffectiveAssistantModel | null {
  const providerMap = new Map(providers.map((p) => [p.id, p] as const));
  const firstGroup = selectableModelGroups[0];
  const firstModel = firstGroup?.models[0];

  if (activeAssistantModel) {
    const matched = models.find(
      (item) =>
        item.providerId === activeAssistantModel.providerId &&
        item.id === activeAssistantModel.modelId,
    );
    const provider = providerMap.get(activeAssistantModel.providerId);
    const catalogLoaded = models.length > 0 || providers.length > 0;
    const isUsable =
      !catalogLoaded ||
      (matched !== undefined ? matched.configured !== false : provider?.configured === true);

    if (isUsable) {
      return {
        providerId: activeAssistantModel.providerId,
        modelId: activeAssistantModel.modelId,
        providerName: provider?.name ?? activeAssistantModel.providerId,
        modelName: matched?.name ?? activeAssistantModel.modelId,
      };
    }
  }

  if (firstGroup && firstModel) {
    return {
      providerId: firstGroup.providerId,
      modelId: firstModel.id,
      providerName: firstGroup.providerName,
      modelName: firstModel.name,
    };
  }

  return null;
}
