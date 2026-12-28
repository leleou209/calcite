import {
  canonicalDeepEqual,
  effectiveReportKind,
  NON_FINAL_DECISION_KINDS,
  REPORT_KINDS,
  type Governance as G,
} from "@calcite/contract";

export function edit(current: G.OrderWrite): G.OrderWrite {
  const next = structuredClone(current);
  next.expectedRevision = current.order.revision;
  next.order.revision++;
  return next;
}

/**
 * 未指定 limits 时的产品默认值：只保留结构安全上限，不设置任何成本额度。
 *
 * 默认路径不要求价格、父账户或资金划拨；`costMicros: 0` 表示该订单不进入
 * 旧预算协议（无账户、无预留、无结算）。其余字段是防止无限膨胀的执行边界，
 * 不是从历史实验推导出的组织结论：分工人数、层级与时限仍由模型在授权内决定。
 */
export const DEFAULT_ORDER_LIMITS: G.Limits = Object.freeze({
  costMicros: 0,
  maxNodes: 64,
  maxDepth: 8,
  parallelism: 4,
  maxAttempts: 6,
  maxIdleTurns: 6,
});

/** 合并调用方给出的 limits（可缺省/部分）与产品默认值，逐项校验。 */
export function normalizeLimits(raw?: Partial<G.Limits> | null): G.Limits {
  const merged: G.Limits = { ...DEFAULT_ORDER_LIMITS, ...(raw ?? {}) };
  const minimums: Record<keyof G.Limits, number> = {
    costMicros: 0, maxNodes: 0, maxDepth: 1, parallelism: 1, maxAttempts: 1, maxIdleTurns: 1,
  };
  for (const key of Object.keys(minimums) as (keyof G.Limits)[]) {
    const value = merged[key];
    if (!Number.isSafeInteger(value) || value < minimums[key]) {
      throw new Error(`任务资源上限 ${key} 无效，请提供有效的整数`);
    }
  }
  return merged;
}

/** 仅当订单确实授予了正成本额度时才走旧预算协议。 */
export function isBudgetedOrder(order: Pick<G.Order, "limits"> | undefined): boolean {
  return order !== undefined && Number.isSafeInteger(order.limits.costMicros) && order.limits.costMicros > 0;
}

export function validateOrder(order: G.Order): void {
  if (!order.id.trim() || !order.objective.trim() || !order.criteria.length ||
      order.criteria.some(c => !c.id.trim() || !c.text.trim()) ||
      new Set(order.criteria.map(c => c.id)).size !== order.criteria.length) {
    throw new Error("任务缺少明确目标，或验收标准为空、重复，请核对任务要求");
  }
  for (const name of ["costMicros","maxNodes","maxDepth","parallelism","maxAttempts","maxIdleTurns"] as const) {
    const n = order.limits[name];
    if (!Number.isSafeInteger(n) || n < (name === "costMicros" || name === "maxNodes" ? 0 : 1)) {
      throw new Error(`任务 ${order.id} 的资源上限无效，请核对预算和尝试次数`);
    }
  }
  if (order.requirements !== undefined &&
      (!Array.isArray(order.requirements) || order.requirements.some(requirement =>
        !requirement || typeof requirement.id !== "string" || !requirement.id.trim() ||
        requirement.kind !== "requirement" || typeof requirement.text !== "string" || !requirement.text.trim()))) {
    throw new Error(`任务 ${order.id} 的追加需求记录无效`);
  }
  if (order.deadlineMs !== undefined && (!Number.isSafeInteger(order.deadlineMs) || order.deadlineMs <= 0)) {
    throw new Error(`任务 ${order.id} 的硬截止时间必须是正整数毫秒`);
  }
  if (order.deadlineSource !== undefined) {
    if (order.deadlineMs === undefined) {
      throw new Error(`任务 ${order.id} 未设置硬截止时不能携带 deadlineSource`);
    }
    if (order.deadlineSource !== "user" && order.deadlineSource !== "inherited" && order.deadlineSource !== "legacy") {
      throw new Error(`任务 ${order.id} 的期限来源无效`);
    }
  }
  if (order.blockedByDeadlineMs !== undefined &&
      (!Number.isSafeInteger(order.blockedByDeadlineMs) || order.blockedByDeadlineMs <= 0)) {
    throw new Error(`任务 ${order.id} 的到期阻塞记录无效`);
  }
  if (!Number.isSafeInteger(order.attempt) || order.attempt < 1 || order.attempt > order.limits.maxAttempts) {
    throw new Error(`任务 ${order.id} 的期限或尝试次数无效`);
  }
}

export function refreshSteps(write: G.OrderWrite): void {
  const accepted = new Set(write.steps.filter(s => s.status === "accepted").map(s => s.id));
  for (const step of write.steps) {
    if (step.status === "pending" || step.status === "ready") {
      step.status = step.needs.every(id => accepted.has(id)) ? "ready" : "pending";
    }
  }
  for (const goal of write.goals) {
    const steps = write.steps.filter(s => s.goalId === goal.id && s.status !== "void");
    if (steps.length && goal.status !== "void") {
      goal.status = steps.every(s => s.status === "accepted") ? "done"
        : steps.some(s => s.status === "blocked") ? "blocked" : "active";
    }
  }
}

function running(state: G.OrderWrite) {
  if (state.order.status !== "running" || state.order.hold) throw new Error(`任务 ${state.order.id} 尚未运行或已暂停`);
}

export function delegate(current: G.OrderWrite, stepId: string, childId: string,
    objective: string, criteria: G.Order["criteria"], limits: G.Limits) {
  running(current);
  const parent = edit(current);
  const step = parent.steps.find(s => s.id === stepId);
  if (!step || step.execution || step.status !== "ready" || step.assignee.kind !== "commander" ||
      canonicalDeepEqual(step.assignee, parent.order.assignee)) {
    throw new Error(`步骤 ${stepId} 尚未就绪、已派发或没有独立的直属指挥官`);
  }
  const cap = current.order.limits;
  if (limits.maxDepth >= cap.maxDepth || limits.maxNodes > cap.maxNodes || limits.costMicros > cap.costMicros ||
      limits.parallelism > cap.parallelism || limits.maxIdleTurns > cap.maxIdleTurns || limits.maxAttempts > cap.maxAttempts) {
    throw new Error(`步骤 ${stepId} 的授权超过上级限制，请减少分工或申请资源`);
  }
  const order: G.Order = {
    id: childId, issuer: parent.order.assignee, assignee: step.assignee,
    parent: { orderId: parent.order.id, stepId }, attempt: 1, revision: 1, status: "issued",
    mode: parent.order.mode, policyRevision: parent.order.policyRevision,
    objective, criteria: structuredClone(criteria), limits: { ...limits },
    ...(parent.order.deadlineMs !== undefined
      ? { deadlineMs: parent.order.deadlineMs, deadlineSource: "inherited" as const }
      : {}),
  };
  validateOrder(order);
  step.status = "running";
  step.execution = { kind: "child", orderId: childId };
  const child: G.OrderWrite = { order, expectedRevision: null, goals: [], steps: [] };
  return { parent, child };
}

/** 报告覆盖上下文：只用于判断新证据是否被引入，不预填任何报告内容。 */
export type ReportCoverage = {
  /** 本订单此前的报告；其 proofs.ref 视为已被覆盖。 */
  priorReports?: readonly G.Report[];
  /** 可被 proof 引用的已验收子报告 id（对应步骤 execution.kind === "child"）。 */
  acceptedChildReports?: readonly string[];
};

/**
 * 可被 proof.ref 引用的已验收工作，按类型分列：
 * - runs：本订单已验收步骤的真实 runId；
 * - childReports：已验收子报告 id（由调用方按子单 orderId 取 activeReportId）。
 * 订单号、未验收/失败/中断的运行与任意文件路径都不属于合法引用。
 */
export function acceptedRefs(
  current: G.OrderWrite,
  childReportId: (orderId: string) => string | undefined,
): { runs: string[]; childReports: string[] } {
  const runs = new Set<string>();
  const childReports = new Set<string>();
  for (const step of current.steps) {
    if (step.status !== "accepted") continue;
    if (step.execution?.kind === "run") runs.add(step.execution.runId);
    else if (step.execution?.kind === "child") {
      const reportId = childReportId(step.execution.orderId);
      if (reportId) childReports.add(reportId);
    }
  }
  return { runs: [...runs], childReports: [...childReports] };
}

function mergeOrderReferences(
  existing: readonly G.TaskReference[] | undefined,
  incoming: readonly G.TaskReference[] | undefined,
): G.TaskReference[] | undefined {
  if (!incoming?.length) return existing ? [...existing] : undefined;
  const merged = [...(existing ?? [])];
  for (const item of incoming) {
    if (!merged.some(r => r.source === item.source && r.ref === item.ref && r.revision === item.revision)) {
      merged.push(structuredClone(item));
    }
  }
  return merged;
}

/**
 * 报告与多轮交流纪律：
 * - 区分五类交流行为：progress / proposal / help / milestone / final；
 * - 每个 proof 必须对应订单冻结的验收标准；
 * - 非最终交流（进度汇报、方案请示、问题求助、阶段性交付）不强制携带新增已验收证据，
 *   保持订单 running，不阻断同一订单下其他无冲突步骤；
 * - 最终交付（final）保持完整门禁：覆盖全部冻结标准，且全部未作废步骤已验收。
 */
export function submitReport(
  current: G.OrderWrite,
  report: G.Report,
  _coverage: ReportCoverage = {},
): G.OrderWrite {
  running(current);
  const { order } = current;
  if (report.orderId !== order.id || report.attempt !== order.attempt || report.basedOnRevision !== order.revision ||
      !report.id.trim() || !report.summary.trim() || !Number.isSafeInteger(report.seq) || report.seq < 1) {
    throw new Error(`任务 ${order.id} 的报告过期或不完整，请重新提交`);
  }
  if (report.kind !== undefined) {
    if (!REPORT_KINDS.includes(report.kind)) {
      throw new Error(`任务 ${order.id} 的交流类型无效：${String(report.kind)}`);
    }
    if ((report.kind === "final") !== report.final) {
      throw new Error(`任务 ${order.id} 的交流类型 ${report.kind} 与 final=${String(report.final)} 冲突`);
    }
  }
  if (report.stepId !== undefined && !current.steps.some(step => step.id === report.stepId)) {
    throw new Error(`任务 ${order.id} 的交流引用了不存在的步骤：${report.stepId}`);
  }
  // 每个 proof 必须对应订单冻结的验收标准；夹带陌生编号时整份拒绝，不能只丢弃该项。
  // 同一标准允许多份有效证据，因此这里按集合校验、不去重。
  const frozen = new Set(order.criteria.map(c => c.id));
  const unknown = [...new Set(report.proofs.filter(p => !frozen.has(p.criterionId)).map(p => p.criterionId))];
  if (unknown.length) {
    throw new Error(
      `任务 ${order.id} 的报告包含不属于冻结验收标准的证据编号：${unknown.join("、")}；` +
      "请只使用任务要求中列出的标准编号，补证后可重新提交",
    );
  }
  const next = edit(current);
  const kind = effectiveReportKind(report);
  if (kind !== "final") return next;
  const proofs = new Set(report.proofs.filter(p => p.digest.trim() && p.ref.trim()).map(p => p.criterionId));
  const missing = order.criteria.filter(c => !proofs.has(c.id));
  if (missing.length) throw new Error(`任务 ${order.id} 缺少验收证据：${missing.map(c => c.text).join("、")}`);
  // 未验收步骤一律不自动作废：模型必须显式完成、或通过 updatePlan 重组计划（pending/ready
  // 步骤可被移出计划）后再提交 final。final 不替模型吞掉未完成的工作。
  const unfinished = next.steps.filter(step => step.status !== "accepted" && step.status !== "void");
  if (unfinished.length) {
    throw new Error(
      `任务 ${order.id} 还有步骤未验收（${unfinished.map(step => step.id).join("、")}），` +
      "请完成这些步骤，或在计划中显式移除尚未开工的步骤后再汇报",
    );
  }
  for (const goal of next.goals) if (goal.status !== "void") goal.status = "done";
  next.order.activeReportId = report.id;
  next.order.status = "awaiting_review";
  return next;
}

export function reviewReport(current: G.OrderWrite, report: G.Report, ruling: G.Ruling, superior?: G.OrderWrite) {
  const { target, decision } = ruling;
  const { order } = current;
  const isFinal = effectiveReportKind(report) === "final";
  const basicMatch =
    order.revision === target.expectedRevision &&
    order.id === target.orderId &&
    order.attempt === target.attempt &&
    report.id === target.reportId &&
    report.orderId === target.orderId &&
    report.attempt === target.attempt &&
    report.seq === target.reportSeq;

  if (isFinal) {
    if (!basicMatch || order.status !== "awaiting_review" || order.hold || order.activeReportId !== target.reportId) {
      throw new Error(`任务 ${order.id} 的报告已失效，请刷新后再验收`);
    }
    if (decision.kind !== "accept") {
      if ((decision.kind !== "supplement" && decision.kind !== "rework") ||
          !decision.reason.trim() || !decision.criterionIds.length ||
          decision.criterionIds.some((id: string) => !order.criteria.some(c => c.id === id))) {
        throw new Error("请指出未满足的验收标准和具体原因");
      }
    }
  } else {
    if (!basicMatch || order.status !== "running" || (order.hold && order.hold !== "waiting")) {
      throw new Error(`任务 ${order.id} 的阶段汇报/请示已失效，请刷新后再批阅`);
    }
    if (decision.kind === "accept") {
      throw new Error("阶段汇报、方案请示或阶段性交付不能用 accept 结单；请使用 approve / revise / answer / hold_escalated / acknowledge，最终交付后再 accept");
    }
    if (decision.kind === "supplement" || decision.kind === "rework") {
      if (!decision.reason.trim() || !decision.criterionIds.length ||
          decision.criterionIds.some(id => !order.criteria.some(c => c.id === id))) {
        throw new Error("请指出未满足的验收标准和具体原因");
      }
    } else if (!NON_FINAL_DECISION_KINDS.includes(decision.kind) || !decision.reason.trim()) {
      throw new Error("请填写具体的批阅意见或答复内容");
    }
  }

  const child = edit(current);
  const parent = superior && edit(superior);
  if (order.parent || parent) {
    const step = parent?.steps.find(s => s.id === order.parent?.stepId);
    if (!parent || parent.order.id !== order.parent?.orderId || !canonicalDeepEqual(parent.order.assignee, order.issuer) ||
        parent.order.status !== "running" || (parent.order.hold && parent.order.hold !== "waiting") ||
        step?.execution?.kind !== "child" || step.execution.orderId !== order.id || step.status !== "running") {
      throw new Error("报告与上级委派不匹配，请核对计划来源");
    }
    if (isFinal && decision.kind === "accept") {
      step.status = "accepted";
      refreshSteps(parent);
    }
    if (parent.order.hold === "waiting") {
      delete parent.order.hold;
      delete parent.wait;
    }
  }

  // 上级批阅/答复附带的资料引用并入子单，确保下属下一回合可直接按引用读取（如文件柜规范）。
  const mergedRefs = mergeOrderReferences(child.order.references, decision.references);
  if (mergedRefs?.length) child.order.references = mergedRefs;

  if (!isFinal) {
    // 多轮批阅、方案修改、问题解答与暂缓确认不消耗正式返工次数，也不锁死订单。
    if (decision.kind === "rework") {
      if (order.attempt === order.limits.maxAttempts) {
        child.order.hold = "blocked";
      } else {
        child.order.status = "running";
        child.order.attempt++;
      }
    } else {
      child.order.status = "running";
      if (child.order.hold === "waiting") {
        delete child.order.hold;
        delete child.wait;
      }
    }
    return { child, parent };
  }

  if (decision.kind === "accept") child.order.status = "accepted";
  else if (decision.kind === "rework" && order.attempt === order.limits.maxAttempts) {
    child.order.hold = "blocked";
  } else {
    child.order.status = "running";
    delete child.order.activeReportId;
    if (decision.kind === "rework") child.order.attempt++;
  }
  return { child, parent };
}
