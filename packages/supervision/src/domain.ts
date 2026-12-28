/**
 * 监督域（纯逻辑，不可变更新）：计划审批 / 预检澄清 / 干预。
 * 不包含 I/O 与传输；存储见 store.ts，接入见 RPC 层。
 */

// ── 计划（Plan）──

export type PlanStatus = "draft" | "waiting" | "approved" | "rejected" | "applied";
export type PlanStepStatus = "pending" | "approved" | "rejected" | "applied";

export interface PlanStep {
  id: string;
  title: string;
  detail?: string;
  status: PlanStepStatus;
}

export interface Plan {
  id: string;
  title: string;
  graphId?: string;
  runId?: string;
  steps: PlanStep[];
  status: PlanStatus;
  createdAt: number;
}

export function createPlan(input: {
  id?: string;
  title: string;
  steps: Array<string | { id?: string; title: string; detail?: string }>;
  graphId?: string;
  runId?: string;
  now?: number;
}): Plan {
  return {
    id: input.id ?? `plan-${Math.random().toString(36).slice(2, 10)}`,
    title: input.title,
    graphId: input.graphId,
    runId: input.runId,
    steps: input.steps.map((s, i) => ({
      id: typeof s === "string" ? `s${i + 1}` : s.id ?? `s${i + 1}`,
      title: typeof s === "string" ? s : s.title,
      detail: typeof s === "string" ? undefined : s.detail,
      status: "pending" as PlanStepStatus,
    })),
    status: "draft",
    createdAt: input.now ?? Date.now(),
  };
}

export function planStatus(plan: Plan, status: PlanStatus): Plan {
  return { ...plan, status };
}

export function approvePlan(plan: Plan): Plan {
  return {
    ...plan,
    status: "approved",
    steps: plan.steps.map((s) => ({ ...s, status: "approved" as PlanStepStatus })),
  };
}

export function rejectPlan(plan: Plan): Plan {
  return {
    ...plan,
    status: "rejected",
    steps: plan.steps.map((s) => ({ ...s, status: "rejected" as PlanStepStatus })),
  };
}

export function applyPlan(plan: Plan): Plan {
  if (plan.status !== "approved") throw new Error(`计划未批准，不能应用：${plan.id}（${plan.status}）`);
  return {
    ...plan,
    status: "applied",
    steps: plan.steps.map((s) => ({ ...s, status: "applied" as PlanStepStatus })),
  };
}

// ── 预检（Preflight）──

export interface PreflightQuestion {
  id: string;
  question: string;
  answer?: string;
}

export interface Preflight {
  id: string;
  graphId: string;
  questions: PreflightQuestion[];
  status: "pending" | "answered";
  createdAt: number;
}

export function createPreflight(graphId: string, questions: string[], now = Date.now()): Preflight {
  return {
    id: `pf-${Math.random().toString(36).slice(2, 10)}`,
    graphId,
    questions: questions.map((q, i) => ({ id: `q${i + 1}`, question: q })),
    status: "pending",
    createdAt: now,
  };
}

export function answerPreflight(pf: Preflight, questionId: string, answer: string): Preflight {
  const questions = pf.questions.map((q) => (q.id === questionId ? { ...q, answer } : q));
  const answered = questions.every((q) => q.answer !== undefined && q.answer.trim() !== "");
  return { ...pf, questions, status: answered ? "answered" : "pending" };
}

export function preflightIsAnswered(pf: Preflight): boolean {
  return pf.status === "answered";
}

// ── 干预（Intervention）──

export type InterventionTarget = "artifact" | "node" | "content";
export type InterventionStatus = "staged" | "applied" | "discarded";

export interface Intervention {
  id: string;
  runId: string;
  target: InterventionTarget;
  targetId: string;
  patch: string;
  note?: string;
  status: InterventionStatus;
  createdAt: number;
}

export function createIntervention(input: {
  runId: string;
  target: InterventionTarget;
  targetId: string;
  patch: string;
  note?: string;
  now?: number;
}): Intervention {
  return {
    id: `iv-${Math.random().toString(36).slice(2, 10)}`,
    runId: input.runId,
    target: input.target,
    targetId: input.targetId,
    patch: input.patch,
    note: input.note,
    status: "staged",
    createdAt: input.now ?? Date.now(),
  };
}

export function setInterventionStatus(iv: Intervention, status: InterventionStatus): Intervention {
  return { ...iv, status };
}

// ── 人工闸门（Gate）──
// 说明：contract 的 GateRequest 只有 pending/answered/expired；这里在域层收紧为
// pending -> answered | cancelled，并携带决策快照，供 store.ts 落盘与重启恢复。

import type { CalciteUiArtifact, VerdictItemDecision } from "@calcite/contract";

export type GateStatus = "pending" | "answered" | "cancelled" | "expired";
export type GateDecisionAction = "approve" | "reject" | "route" | "edit_and_approve";

export interface GateDecision {
  action: GateDecisionAction;
  reason?: string;
  route?: string;
  editedPayload?: string;
  comment?: string;
  chosenOption?: string;
  formValues?: Record<string, unknown>;
  itemDecisions?: Record<string, VerdictItemDecision>;
  uiState?: Record<string, unknown>;
  /** W30：节点级 interrupt / gate 放行时同步写回黑板的状态补丁。 */
  editedState?: Record<string, unknown>;
  decidedBy?: string;
  decidedAt: number;
}

export interface GateRequest {
  id: string;
  graphId: string;
  runId: string;
  branchId: string;
  nodeUid: string;
  /** W21-3：当前节点槽位 entry 序号，用于重启后按 (runId, nodeUid, entry) 幂等回放。 */
  entry?: number;
  prompt: string;
  currentPayload: string;
  options?: string[];
  allowEditPayload: boolean;
  /** W27：OpenUI 动态审批台视图产物。 */
  uiArtifact?: CalciteUiArtifact;
  requestedAt: number;
  answeredAt?: number;
  /** W21-3：已回答闸门被运行时幂等消费的时间戳。 */
  consumedAt?: number;
  status: GateStatus;
  decision?: GateDecision;
}

export interface CreateGateRequestInput {
  id?: string;
  graphId: string;
  runId: string;
  branchId: string;
  nodeUid: string;
  entry?: number;
  prompt: string;
  currentPayload: string;
  options?: string[];
  allowEditPayload?: boolean;
  uiArtifact?: CalciteUiArtifact;
  now?: number;
}

export function createGateRequest(input: CreateGateRequestInput): GateRequest {
  return {
    id: input.id ?? `gate-${Math.random().toString(36).slice(2, 10)}`,
    graphId: input.graphId,
    runId: input.runId,
    branchId: input.branchId,
    nodeUid: input.nodeUid,
    ...(input.entry !== undefined ? { entry: input.entry } : {}),
    prompt: input.prompt,
    currentPayload: input.currentPayload,
    options: input.options,
    allowEditPayload: input.allowEditPayload ?? false,
    ...(input.uiArtifact !== undefined ? { uiArtifact: input.uiArtifact } : {}),
    requestedAt: input.now ?? Date.now(),
    status: "pending",
  };
}

/**
 * 应答闸门：pending -> answered。
 * 重复应答 / 非法 route / 未允许编辑而 edit_and_approve → 抛错（fail-loud，不静默）。
 */
export function resolveGateRequest(req: GateRequest, decision: GateDecision): GateRequest {
  if (req.status !== "pending") {
    throw new Error(`闸门已终结，不能重复应答：${req.id}（${req.status}）`);
  }
  if (decision.action === "route") {
    if (decision.route === undefined) {
      throw new Error(`route 决策必须提供 route：${req.id}`);
    }
    if (req.options !== undefined && req.options.length > 0 && !req.options.includes(decision.route)) {
      throw new Error(`非法路由 '${decision.route}'，合法路由：${req.options.join(", ")}`);
    }
  }
  if (decision.action === "edit_and_approve") {
    if (!req.allowEditPayload) {
      throw new Error(`闸门未允许编辑负载，不能 edit_and_approve：${req.id}`);
    }
    if (decision.editedPayload === undefined) {
      throw new Error(`edit_and_approve 必须提供 editedPayload：${req.id}`);
    }
  }
  const frozenUi =
    req.uiArtifact && (decision.uiState || decision.formValues || decision.itemDecisions)
      ? {
          ...req.uiArtifact,
          interactionState: {
            ...(req.uiArtifact.interactionState ?? {}),
            ...(decision.formValues ?? {}),
            ...(decision.itemDecisions ? { itemDecisions: decision.itemDecisions } : {}),
            ...(decision.uiState ?? {}),
          },
        }
      : req.uiArtifact;
  return {
    ...req,
    ...(frozenUi !== undefined ? { uiArtifact: frozenUi } : {}),
    status: "answered",
    decision,
  };
}

/** 取消闸门：pending -> cancelled（已终结则抛错）。 */
export function cancelGateRequest(
  req: GateRequest,
  reason?: string,
  now: number = Date.now(),
): GateRequest {
  if (req.status !== "pending") {
    throw new Error(`闸门已终结，不能取消：${req.id}（${req.status}）`);
  }
  return {
    ...req,
    status: "cancelled",
    decision: { action: "reject", reason: reason ?? "cancelled", decidedAt: now },
  };
}
