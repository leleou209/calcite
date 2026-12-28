/**
 * G19 · DemoDaemon 的监督治理内存实现（8 个 RPC 的离线闭环）。
 */
import type { Governance } from "@calcite/contract";
import {
  decodeGovernanceCursor,
  encodeGovernanceCursor,
  governanceDomainKey,
  isGovernanceCursorExpired,
  sameGovernanceDomain,
} from "../../../lib/governance-view.ts";
import {
  assistantEndpoint,
  cloneValue,
  commanderEndpoint,
  M1_REQUEST_KINDS,
  OPEN_LIMITS,
  pickNode,
  readDemoLimits,
  requireDemoPolicyInput,
  requireInteger,
  requireString,
  STATUS_ORDER,
  validateDemoViewLimit,
  type DemoGovernanceContext,
  type DemoOrderBundle,
} from "./demo-types.ts";
import { ensureDemoDomainMembers, seedDemoGraph } from "./demo-seed.ts";

export class DemoGovernance {
  private readonly bundles = new Map<string, DemoOrderBundle>();
  private readonly members: Governance.Member[] = [];
  private readonly requests: Governance.RequestRecord[] = [];
  private readonly balances = new Map<string, Governance.Balance>();
  private readonly policies = new Map<string, Governance.Policy>();
  private readonly previews = new Map<string, Governance.View["previews"][string]>();
  private readonly actions = new Map<string, Governance.ActionView>();
  private readonly startKeys = new Map<string, { orderId: string; revision: number }>();
  private readonly resolutions = new Map<string, Governance.Resolution>();
  private readonly takeovers = new Set<string>();
  private seq = 1;
  private orderSeq = 0;
  private requestSeq = 0;
  private readonly ctx: DemoGovernanceContext;

  constructor(ctx: DemoGovernanceContext) {
    this.ctx = ctx;
  }

  seed(): void {
    if (this.bundles.size > 0) return;
    const graphIds = this.ctx.listGraphIds();
    graphIds.forEach((graphId, index) => {
      const branchId = this.ctx.activeBranchId(graphId) || this.ctx.listBranchIds(graphId)[0];
      if (!branchId) return;
      seedDemoGraph(
        {
          ctx: this.ctx,
          bundles: this.bundles,
          members: this.members,
          requests: this.requests,
          balances: this.balances,
          policies: this.policies,
          previews: this.previews,
          nextOrderId: () => `order-gov-${++this.orderSeq}`,
        },
        graphId,
        branchId,
        index === 0,
      );
    });
  }

  handleRpc(method: string, params: unknown): unknown {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      case "governance.start": return this.start(p);
      case "governance.view": return this.view(p);
      case "governance.control": return this.control(p);
      case "governance.review": return this.review(p);
      case "governance.request": return this.request(p);
      case "governance.resolve": return this.resolve(p);
      case "governance.policy": return this.policy(p);
      case "governance.action": return this.action(p);
      default: return this.fail(-32601, `演示模式未实现方法：${method}`, 404, "METHOD_NOT_FOUND");
    }
  }

  private start(p: Record<string, unknown>): { orderId: string; revision: number } {
    const domain = this.requireDomain(p);
    const key = this.requireKey(p);
    const existingStart = this.startKeys.get(key);
    if (existingStart) return cloneValue(existingStart);
    const threadId = requireString(p.threadId, "threadId", this.ctx);
    const objective = requireString(p.objective, "objective", this.ctx);
    const criteria = Array.isArray(p.criteria) && p.criteria.length > 0
      ? (cloneValue(p.criteria) as Governance.Order["criteria"])
      : this.fail(-32602, "至少冻结一条验收标准", 400, "INVALID_PARAMS", { field: "criteria" });
    const limits = readDemoLimits(p.limits, this.ctx) ?? { ...OPEN_LIMITS };
    const policyInput = requireDemoPolicyInput(p.policy, this.ctx);
    const mode = p.mode === "proposal" || p.mode === "bounded"
      ? p.mode
      : this.fail(-32602, "mode 必须是 proposal 或 bounded", 400, "INVALID_PARAMS", { field: "mode" });
    let deadlineMs: number | undefined;
    if (p.deadlineMs !== undefined) {
      if (typeof p.deadlineMs !== "number" || !Number.isSafeInteger(p.deadlineMs) || p.deadlineMs <= 0) {
        this.fail(-32602, "deadlineMs 必须是正整数毫秒", 400, "INVALID_PARAMS", { field: "deadlineMs" });
      }
      deadlineMs = p.deadlineMs;
    }

    const orderId = `order-gov-${++this.orderSeq}`;
    const defaultCommander = pickNode(this.ctx.nodeUids(domain.rootGraphId), ["n_planner", "n_engineer", "n_root"]);
    const commander = commanderEndpoint(domain, defaultCommander);
    const order: Governance.Order = {
      id: orderId,
      issuer: assistantEndpoint(domain, threadId),
      assignee: commander,
      attempt: 1,
      revision: 1,
      mode,
      policyRevision: 1,
      objective,
      criteria,
      limits,
      ...(deadlineMs !== undefined ? { deadlineMs, deadlineSource: "user" as const } : {}),
      status: "issued",
    };
    this.bundles.set(orderId, {
      domain,
      order,
      goals: [{ id: "g1", title: "完成目标", status: "active" }],
      steps: [{ id: "s1", goalId: "g1", needs: [], expected: "提交可检查的结果", assignee: commander, status: "ready" }],
    });
    this.policies.set(orderId, { revision: 1, ...policyInput });
    if (limits.costMicros > 0) {
      this.balances.set(orderId, {
        orderId, authorized: limits.costMicros, spent: 0, reserved: 0, available: limits.costMicros,
      });
    }
    ensureDemoDomainMembers(this.ctx, this.members, domain);
    this.seq += 1;
    const receipt: Governance.Receipt = { actionId: key, orderId, revision: 1, outcome: "applied", ref: orderId };
    this.recordAction(key, receipt, "applied", { orderId });
    this.startKeys.set(key, { orderId, revision: 1 });
    return { orderId, revision: 1 };
  }

  private view(p: Record<string, unknown>): Governance.View {
    const domain = this.requireDomain(p);
    const limit = validateDemoViewLimit(p.limit, this.ctx);
    const orderId = typeof p.orderId === "string" && p.orderId.trim() ? p.orderId.trim() : undefined;
    const filterKey = orderId ?? "";
    const all = [...this.bundles.values()]
      .filter((bundle) => sameGovernanceDomain(bundle.domain, domain))
      .filter((bundle) => !orderId || bundle.order.id === orderId)
      .sort((a, b) =>
        STATUS_ORDER[a.order.status] - STATUS_ORDER[b.order.status] ||
        (a.order.id < b.order.id ? -1 : a.order.id > b.order.id ? 1 : 0));
    if (orderId && all.length === 0) {
      this.fail(-32004, `任务不存在：${orderId}`, 404, "GOVERNANCE_ORDER_NOT_FOUND");
    }
    let offset = 0;
    if (typeof p.cursor === "string" && p.cursor.trim()) {
      const cursor = decodeGovernanceCursor(p.cursor.trim());
      if (!cursor) this.fail(-32009, "游标格式无效，请从第一页重取", 409, "GOVERNANCE_CURSOR_EXPIRED");
      if (isGovernanceCursorExpired(cursor, { domainKey: governanceDomainKey(domain), seq: this.seq, filterKey })) {
        this.fail(-32009, "游标已过期：域、筛选或快照序号已变化，请从第一页重取", 409, "GOVERNANCE_CURSOR_EXPIRED");
      }
      offset = cursor.offset;
    }
    const page = all.slice(offset, offset + limit);
    const pageIds = new Set(page.map((bundle) => bundle.order.id));
    const goalsByOrder: Governance.View["goalsByOrder"] = {};
    const stepsByOrder: Governance.View["stepsByOrder"] = {};
    const pending: Governance.View["pending"] = [];
    for (const bundle of page) {
      goalsByOrder[bundle.order.id] = cloneValue(bundle.goals);
      stepsByOrder[bundle.order.id] = cloneValue(bundle.steps);
      if (bundle.report && bundle.order.activeReportId === bundle.report.id &&
          (bundle.order.status === "awaiting_review" || bundle.order.status === "running")) {
        pending.push({ orderId: bundle.order.id, report: cloneValue(bundle.report) });
      }
    }
    const requests = this.requests.filter((request) => pageIds.has(request.orderId));
    const previewRefs = new Set<string>();
    for (const request of requests) {
      if (request.input.kind === "graph") previewRefs.add(request.input.previewRef);
    }
    if (typeof p.previewRef === "string" && p.previewRef.trim()) {
      const previewRef = p.previewRef.trim();
      if (!this.previews.has(previewRef)) {
        this.fail(-32004, `预演不存在或已过期：${previewRef}`, 404, "GOVERNANCE_PREVIEW_NOT_FOUND");
      }
      previewRefs.add(previewRef);
    }
    const previews: Governance.View["previews"] = {};
    for (const previewRef of previewRefs) {
      const preview = this.previews.get(previewRef);
      if (preview) previews[previewRef] = cloneValue(preview);
    }
    const balances = page.map((b) => this.balances.get(b.order.id)).filter((b): b is Governance.Balance => Boolean(b));
    const policies: Record<string, Governance.Policy> = {};
    for (const bundle of page) {
      const policy = this.policies.get(bundle.order.id);
      if (policy) policies[bundle.order.id] = cloneValue(policy);
    }
    const nextOffset = offset + page.length;
    return {
      rootGraphId: domain.rootGraphId,
      branchId: domain.branchId,
      seq: this.seq,
      orders: page.map((bundle) => cloneValue(bundle.order)),
      goalsByOrder,
      stepsByOrder,
      pending: cloneValue(pending),
      members: cloneValue(this.members.filter((m) => sameGovernanceDomain(m.key, domain))),
      requests: cloneValue(requests),
      balances: cloneValue(balances),
      policies,
      previews,
      ...(nextOffset < all.length
        ? { nextCursor: encodeGovernanceCursor({ v: 1, domainKey: governanceDomainKey(domain), seq: this.seq, offset: nextOffset, filterKey }) }
        : {}),
    };
  }

  private control(p: Record<string, unknown>): Governance.Receipt {
    const mutation = this.requireMutation(p);
    const key = mutation.idempotencyKey;
    const existing = this.actions.get(key);
    if (existing) return cloneValue(existing.receipt);
    const action = p.action;
    if (action !== "pause" && action !== "resume" && action !== "stop" && action !== "takeover" && action !== "setDeadline") {
      this.fail(-32602, `不支持的控制动作：${String(action)}`, 400, "INVALID_PARAMS", { field: "action" });
    }
    const reason = requireString(p.reason, "reason", this.ctx);
    const { bundle } = mutation;
    if (bundle.order.status === "accepted" || bundle.order.status === "cancelled" || bundle.order.status === "superseded") {
      this.fail(-32022, "任务已结束，不能再控制", 422, "GOVERNANCE_ORDER_TERMINAL");
    }
    if (action === "setDeadline") {
      const nextDeadline = p.deadlineMs;
      if (nextDeadline !== null && (typeof nextDeadline !== "number" || !Number.isSafeInteger(nextDeadline) || nextDeadline <= 0)) {
        this.fail(-32602, "deadlineMs 必须是正整数毫秒或 null", 400, "INVALID_PARAMS", { field: "deadlineMs" });
      }
      if (typeof p.resumeAfterChange !== "boolean") {
        this.fail(-32602, "setDeadline 必须提供布尔值 resumeAfterChange", 400, "INVALID_PARAMS", { field: "resumeAfterChange" });
      }
      if (nextDeadline === null) {
        delete bundle.order.deadlineMs;
        delete bundle.order.deadlineSource;
      } else {
        bundle.order.deadlineMs = nextDeadline;
        bundle.order.deadlineSource = "user";
      }
      if (p.resumeAfterChange && bundle.order.hold === "blocked" && bundle.order.blockedByDeadlineMs !== undefined) {
        delete bundle.order.hold;
        delete bundle.order.blockedByDeadlineMs;
      }
    } else if (action === "pause") {
      if (bundle.order.hold === "paused") this.fail(-32022, "任务已经暂停", 422, "GOVERNANCE_ALREADY_PAUSED");
      bundle.order.hold = "paused";
    } else if (action === "resume") {
      if (bundle.order.deadlineMs !== undefined && bundle.order.deadlineMs <= Date.now()) {
        this.fail(-32022, "任务已到硬截止时间，请先延期或解除截止时间后选择续办", 422, "GOVERNANCE_DEADLINE_EXPIRED");
      }
      if (bundle.order.hold !== "paused" && bundle.order.hold !== "blocked") {
        this.fail(-32022, "任务当前未暂停，不能恢复", 422, "GOVERNANCE_NOT_PAUSED");
      }
      delete bundle.order.hold;
      delete bundle.order.blockedByDeadlineMs;
    } else if (action === "stop") {
      bundle.order.status = "cancelled";
      delete bundle.order.hold;
      delete bundle.order.activeReportId;
    } else {
      bundle.order.hold = "paused";
      this.takeovers.add(bundle.order.id);
      const policy = this.policies.get(bundle.order.id);
      if (policy) {
        policy.humanFinalReview = true;
        policy.revision += 1;
        bundle.order.policyRevision = policy.revision;
      }
    }
    bundle.order.revision += 1;
    this.seq += 1;
    const receipt: Governance.Receipt = {
      actionId: key, orderId: bundle.order.id, revision: bundle.order.revision,
      outcome: "applied", ref: `${action}:${reason.slice(0, 40)}`,
    };
    this.recordAction(key, receipt, "applied", { action });
    return receipt;
  }

  private review(p: Record<string, unknown>): Governance.Receipt {
    const mutation = this.requireMutation(p);
    const key = mutation.idempotencyKey;
    const existing = this.actions.get(key);
    if (existing) return cloneValue(existing.receipt);
    const { bundle } = mutation;
    const reportId = requireString(p.reportId, "reportId", this.ctx);
    const reportSeq = requireInteger(p.reportSeq, "reportSeq", this.ctx);
    const attempt = requireInteger(p.attempt, "attempt", this.ctx);
    const report = bundle.report;
    const mismatch = !report || bundle.order.activeReportId !== reportId || report.id !== reportId ||
      report.seq !== reportSeq || report.attempt !== attempt || bundle.order.attempt !== attempt;
    if (mismatch) {
      this.fail(-32009, "报告已过期：报告版本、尝试或任务修订与当前状态不一致", 409, "GOVERNANCE_REPORT_STALE", {
        currentReportId: report?.id ?? null, currentReportSeq: report?.seq ?? null,
        currentAttempt: bundle.order.attempt, currentRevision: bundle.order.revision,
      });
    }
    const decision = p.decision as Governance.Decision | undefined;
    if (!decision || (decision.kind !== "accept" && decision.kind !== "supplement" && decision.kind !== "rework")) {
      this.fail(-32602, "缺少合法的验收决定", 400, "INVALID_PARAMS", { field: "decision.kind" });
    }
    if (decision.kind !== "accept") {
      if (!decision.reason.trim()) this.fail(-32602, "退回必须填写原因", 400, "INVALID_PARAMS", { field: "decision.reason" });
      if (!Array.isArray(decision.criterionIds) || decision.criterionIds.length === 0) {
        this.fail(-32602, "退回必须选择至少一条验收标准", 400, "INVALID_PARAMS", { field: "decision.criterionIds" });
      }
    }
    if (decision.kind === "accept") {
      bundle.order.status = "accepted";
      delete bundle.order.hold;
      delete bundle.order.activeReportId;
      for (const goal of bundle.goals) goal.status = "done";
      for (const step of bundle.steps) step.status = "accepted";
    } else if (decision.kind === "supplement") {
      bundle.order.status = "running";
      bundle.order.hold = "waiting";
      delete bundle.order.activeReportId;
    } else {
      bundle.order.status = "running";
      delete bundle.order.hold;
      bundle.order.attempt += 1;
      delete bundle.order.activeReportId;
      for (const step of bundle.steps) step.status = "pending";
      for (const goal of bundle.goals) goal.status = "active";
    }
    bundle.order.revision += 1;
    this.seq += 1;
    const receipt: Governance.Receipt = {
      actionId: key, orderId: bundle.order.id, revision: bundle.order.revision, outcome: "applied", ref: decision.kind,
    };
    this.recordAction(key, receipt, "applied", { decision: decision.kind });
    return receipt;
  }

  private request(p: Record<string, unknown>): Governance.Receipt {
    const mutation = this.requireMutation(p);
    const key = mutation.idempotencyKey;
    const existing = this.actions.get(key);
    if (existing) return cloneValue(existing.receipt);
    const input = p.input as Governance.RequestInput | undefined;
    if (!input || typeof input !== "object" || typeof input.reason !== "string" || !input.reason.trim()) {
      this.fail(-32602, "申请必须填写原因", 400, "INVALID_PARAMS", { field: "input.reason" });
    }
    if (!M1_REQUEST_KINDS.has(input.kind)) {
      this.fail(-32022, `M1 暂不支持该申请类型：${String(input.kind)}`, 422, "GOVERNANCE_UNSUPPORTED_REQUEST");
    }
    if (input.kind === "budget" && (!Number.isInteger(input.additionalMicros) || input.additionalMicros <= 0)) {
      this.fail(-32602, "追加额度必须是大于 0 的整数微美元", 400, "INVALID_PARAMS", { field: "input.additionalMicros" });
    }
    if (input.kind === "support" && !input.question.trim()) {
      this.fail(-32602, "求助必须填写问题", 400, "INVALID_PARAMS", { field: "input.question" });
    }
    if (input.kind === "permission" && input.requestedPrefabIds.length === 0) {
      this.fail(-32602, "至少申请一个能力 ID", 400, "INVALID_PARAMS", { field: "input.requestedPrefabIds" });
    }
    const { bundle } = mutation;
    const requestId = `req-gov-${++this.requestSeq}`;
    this.requests.push({
      id: requestId, orderId: bundle.order.id, attempt: bundle.order.attempt, revision: 1,
      requester: cloneValue(bundle.order.assignee), recipient: "user",
      digest: `sha256:${requestId}:${bundle.order.id}`, state: "pending", input: cloneValue(input),
    });
    bundle.order.revision += 1;
    this.seq += 1;
    const receipt: Governance.Receipt = {
      actionId: key, orderId: bundle.order.id, revision: bundle.order.revision, outcome: "applied", ref: requestId,
    };
    this.recordAction(key, receipt, "applied", { requestId });
    return receipt;
  }

  private resolve(p: Record<string, unknown>): Governance.Receipt {
    const mutation = this.requireMutation(p);
    const key = mutation.idempotencyKey;
    const existing = this.actions.get(key);
    if (existing) return cloneValue(existing.receipt);
    const resolution = p.resolution as Governance.Resolution | undefined;
    if (!resolution || typeof resolution !== "object") {
      this.fail(-32602, "缺少决定内容", 400, "INVALID_PARAMS", { field: "resolution" });
    }
    if (resolution.outcome !== "approve" && resolution.outcome !== "reject" && resolution.outcome !== "answer") {
      this.fail(-32602, `不支持的决定：${String(resolution.outcome)}`, 400, "INVALID_PARAMS", { field: "resolution.outcome" });
    }
    if (!resolution.reason.trim()) {
      this.fail(-32602, "决定必须填写原因", 400, "INVALID_PARAMS", { field: "resolution.reason" });
    }
    const request = this.requests.find((item) => item.id === resolution.requestId);
    if (!request || request.orderId !== mutation.orderId) {
      this.fail(-32004, `申请不存在：${resolution.requestId}`, 404, "GOVERNANCE_REQUEST_NOT_FOUND");
    }
    if (request.state !== "pending") {
      this.fail(-32009, "申请已经处理，不能重复决定", 409, "GOVERNANCE_REQUEST_CONFLICT", { currentState: request.state });
    }
    if (request.revision !== resolution.expectedRequestRevision) {
      this.fail(-32009, "申请修订已变化，请重新核对", 409, "GOVERNANCE_REQUEST_CONFLICT", { currentRevision: request.revision });
    }
    if (request.digest !== resolution.digest) {
      this.fail(-32009, "申请摘要不匹配，请重新查看原申请", 409, "GOVERNANCE_DIGEST_MISMATCH");
    }
    const isSupport = request.input.kind === "support";
    if (isSupport && resolution.outcome === "approve") {
      this.fail(-32022, "求助申请只能回答或拒绝", 422, "GOVERNANCE_UNSUPPORTED_DECISION");
    }
    if (!isSupport && resolution.outcome === "answer") {
      this.fail(-32022, "只有求助申请可以回答", 422, "GOVERNANCE_UNSUPPORTED_DECISION");
    }
    const { bundle } = mutation;
    if (resolution.outcome === "reject") {
      request.state = "rejected";
    } else if (request.input.kind === "budget") {
      const balance = this.balances.get(bundle.order.id);
      if (!balance) this.fail(-32004, "预算账户不存在", 404, "GOVERNANCE_BALANCE_NOT_FOUND");
      balance.authorized += request.input.additionalMicros;
      balance.available += request.input.additionalMicros;
      request.state = "applied";
    } else if (request.input.kind === "permission") {
      const policy = this.policies.get(bundle.order.id);
      if (!policy) this.fail(-32004, "策略不存在", 404, "GOVERNANCE_POLICY_NOT_FOUND");
      policy.allowedPrefabIds = [...new Set([...policy.allowedPrefabIds, ...request.input.requestedPrefabIds])];
      policy.revision += 1;
      bundle.order.policyRevision = policy.revision;
      request.state = "applied";
    } else if (request.input.kind === "graph") {
      request.state = "approved";
    } else {
      request.state = "applied";
    }
    request.revision += 1;
    this.resolutions.set(request.id, cloneValue(resolution));
    bundle.order.revision += 1;
    this.seq += 1;
    const receipt: Governance.Receipt = {
      actionId: key, orderId: bundle.order.id, revision: bundle.order.revision, outcome: "applied", ref: request.id,
    };
    this.recordAction(key, receipt, "applied", { requestId: request.id });
    return receipt;
  }

  private policy(p: Record<string, unknown>): Governance.Receipt {
    const mutation = this.requireMutation(p);
    const key = mutation.idempotencyKey;
    const existing = this.actions.get(key);
    if (existing) return cloneValue(existing.receipt);
    const expectedPolicyRevision = requireInteger(p.expectedPolicyRevision, "expectedPolicyRevision", this.ctx);
    const policyInput = requireDemoPolicyInput(p.policy, this.ctx);
    const { bundle } = mutation;
    const policy = this.policies.get(bundle.order.id);
    if (!policy) this.fail(-32004, "策略不存在", 404, "GOVERNANCE_POLICY_NOT_FOUND");
    if (policy.revision !== expectedPolicyRevision) {
      this.fail(-32009, "策略版本已更新，请重新加载", 409, "GOVERNANCE_POLICY_CONFLICT", { currentRevision: policy.revision });
    }
    const next: Governance.Policy = { revision: policy.revision + 1, ...policyInput };
    this.policies.set(bundle.order.id, next);
    bundle.order.policyRevision = next.revision;
    bundle.order.revision += 1;
    this.seq += 1;
    const receipt: Governance.Receipt = {
      actionId: key, orderId: bundle.order.id, revision: bundle.order.revision, outcome: "applied", ref: `policy:${next.revision}`,
    };
    this.recordAction(key, receipt, "applied", { policyRevision: String(next.revision) });
    return receipt;
  }

  private action(p: Record<string, unknown>): Governance.ActionView {
    const domain = this.requireDomain(p);
    const key = this.requireKey(p);
    const existing = this.actions.get(key);
    if (existing) return cloneValue(existing);
    const start = this.startKeys.get(key);
    if (start) {
      return {
        receipt: { actionId: key, orderId: start.orderId, revision: start.revision, outcome: "applied" },
        state: "applied",
        refs: { orderId: start.orderId },
      };
    }
    return {
      receipt: { actionId: key, orderId: "", revision: 0, outcome: "pending" },
      state: "unknown",
      diagnostic: {
        source: `demo:${domain.rootGraphId}/${domain.branchId}`,
        cause: "未找到该动作键对应的服务端回执",
        impact: "无法确认动作是否已生效，不能换键重复执行",
        recovery: "保持原动作键，重连后再次执行 governance.action 核对",
      },
    };
  }

  private requireDomain(p: Record<string, unknown>): Governance.Domain {
    if (typeof p.rootGraphId !== "string" || !p.rootGraphId.trim()) {
      this.fail(-32602, "rootGraphId 不能为空", 400, "INVALID_PARAMS", { field: "rootGraphId" });
    }
    if (typeof p.branchId !== "string" || !p.branchId.trim()) {
      this.fail(-32602, "branchId 不能为空", 400, "INVALID_PARAMS", { field: "branchId" });
    }
    const domain: Governance.Domain = { rootGraphId: p.rootGraphId.trim(), branchId: p.branchId.trim() };
    if (!this.ctx.listGraphIds().includes(domain.rootGraphId)) {
      this.fail(-32004, `图不存在：${domain.rootGraphId}`, 404, "GOVERNANCE_DOMAIN_NOT_FOUND");
    }
    if (!this.ctx.listBranchIds(domain.rootGraphId).includes(domain.branchId)) {
      this.fail(-32004, `分支不存在：${domain.branchId}`, 404, "GOVERNANCE_DOMAIN_NOT_FOUND");
    }
    return domain;
  }

  private requireKey(p: Record<string, unknown>): string {
    if (typeof p.idempotencyKey !== "string" || !p.idempotencyKey.trim()) {
      this.fail(-32602, "idempotencyKey 不能为空", 400, "INVALID_PARAMS", { field: "idempotencyKey" });
    }
    return p.idempotencyKey.trim();
  }

  private requireMutation(p: Record<string, unknown>) {
    const domain = this.requireDomain(p);
    const orderId = requireString(p.orderId, "orderId", this.ctx);
    const expectedRevision = requireInteger(p.expectedRevision, "expectedRevision", this.ctx);
    const idempotencyKey = this.requireKey(p);
    const bundle = this.bundles.get(orderId);
    if (!bundle || !sameGovernanceDomain(bundle.domain, domain)) {
      this.fail(-32004, `任务不存在：${orderId}`, 404, "GOVERNANCE_ORDER_NOT_FOUND");
    }
    if (bundle.order.revision !== expectedRevision) {
      this.fail(-32009, `任务修订已变化：期望 ${expectedRevision}，当前 ${bundle.order.revision}`, 409, "GOVERNANCE_REVISION_CONFLICT", {
        currentRevision: bundle.order.revision, expectedRevision,
      });
    }
    return { bundle, domain, orderId, expectedRevision, idempotencyKey };
  }

  private recordAction(
    key: string,
    receipt: Governance.Receipt,
    state: Governance.ActionView["state"],
    refs?: Record<string, string>,
  ): void {
    this.actions.set(key, { receipt: cloneValue(receipt), state, ...(refs ? { refs } : {}) });
  }

  private fail(
    code: number,
    message: string,
    httpStatus: number,
    domainCode?: string,
    data?: Record<string, unknown>,
  ): never {
    throw this.ctx.makeError(code, message, httpStatus, domainCode, data);
  }
}
