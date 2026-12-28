/**
 * Core Governance Host mutations (`issue`, `start`, `activeRoots`, `amendRoot`, `stopRoot`,
 * `reviewRoot`, `userPolicy`, `userReview`, `userResolve`, `userRequest`), composing
 * `host-board-ops.ts` and `host-worktree-ops.ts` to keep every file <= 800 lines.
 */
import {
  canonicalDeepEqual,
  canonicalJson,
  isValidDeadlineMs,
  sha256Hex,
  type Governance as G,
} from "@calcite/contract";
import {
  accountChildModelSpend,
  applyDecision,
  checkPreview,
  permissionCeiling,
  policyRevisionTargets,
  settleChild,
} from "../commander-port.ts";
import { unifiedAccount } from "../accounting.ts";
import { appendMissionConstraint, provisionMissionVault } from "../mission-vault.ts";
import { distillMissionToPlaybook } from "../playbook-distiller.ts";
import { edit, isBudgetedOrder, normalizeLimits, reviewReport, validateOrder } from "../order.ts";
import { createRequest, requestIdFor, resolveRequest } from "../requests.ts";
import { planDelegationReservation } from "../run-budget.ts";
import { batch, takenOverByUser } from "../store.ts";
import { isRecord } from "../validate-input.ts";
import { createHostBoardOps } from "./host-board-ops.ts";
import { createHostWorktreeOps } from "./host-worktree-ops.ts";
import {
  MAX_CONCURRENT_ROOT_ORDERS,
  type HostQueriesApi,
  type HostRuntimeContext,
} from "./host-types.ts";
import type { HostControlApi } from "./host-control.ts";

export function createHostMutations(
  ctx: HostRuntimeContext,
  queries: HostQueriesApi,
  controlApi: HostControlApi,
) {
  const {
    workspace,
    domain,
    store,
    kernel,
    now,
    assertOpen,
    revision,
    topology,
    policyFor,
    userBase,
  } = ctx;

  const boardOps = createHostBoardOps(ctx);
  const worktreeOps = createHostWorktreeOps(ctx);

  function autoProvisionMissionVault(order: G.Order): void {
    const vault = workspace.vault;
    if (!vault || order.parent) return;
    try {
      const policy = policyFor(order.id);
      provisionMissionVault(vault, {
        order,
        graphId: domain.rootGraphId,
        branchId: domain.branchId,
        nowMs: now(),
        workspaceDir: workspace.workspaceDir,
        ...(policy?.allowedPrefabIds ? { prefabs: policy.allowedPrefabIds } : {}),
      });
    } catch {
      /* Vault provisioning failure never blocks mission creation */
    }
  }

  function autoDistillAcceptedRoot(rootOrderId: string): void {
    if (!workspace.workspaceDir) return;
    try {
      distillMissionToPlaybook({
        workspaceDir: workspace.workspaceDir,
        rootOrderId,
        graphId: domain.rootGraphId,
        snapshot: store.snapshot(),
        vault: workspace.vault,
        nowMs: now(),
      });
    } catch {
      /* Institutional playbook distillation failure never blocks mission acceptance */
    }
  }

  function issue(
    id: string,
    threadId: string,
    commanderId: string,
    objective: string,
    criteria: G.Order["criteria"],
    limits?: Partial<G.Limits>,
    deadlineMs?: number,
    policy?: Omit<G.Policy, "revision">,
    mode: G.Order["mode"] = "bounded",
  ) {
    assertOpen();
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId };
    const member = queries.members(issuer).find((x) => x.commanderId === commanderId);
    if (!member || !threadId.trim()) throw new Error("请指定有效的助手、直属指挥官和期限");
    if (deadlineMs !== undefined && (!isValidDeadlineMs(deadlineMs) || deadlineMs <= now())) {
      throw new Error("请指定有效的助手、直属指挥官和期限");
    }
    if (mode !== "proposal" && mode !== "bounded") throw new Error("不支持的任务模式");
    const resolvedLimits = normalizeLimits(limits);
    const order: G.Order = {
      id,
      issuer,
      assignee: { ...member.key, kind: "commander", incarnation: member.incarnation },
      objective,
      criteria,
      limits: resolvedLimits,
      ...(deadlineMs !== undefined ? { deadlineMs, deadlineSource: "user" as const } : {}),
      attempt: 1,
      revision: 1,
      mode,
      policyRevision: 1,
      status: "issued",
    };
    const c = batch(domain, "issue/" + id, sha256Hex(canonicalJson([order, policy ?? null])), {
      order,
      expectedRevision: null,
      steps: [],
      goals: [],
    });
    if (isBudgetedOrder(order)) {
      c.ledger.push({ kind: "grant", entryId: id, accountId: id, approvalId: id, reservationId: id, micros: resolvedLimits.costMicros });
    }
    if (policy) c.policies.push({ orderId: id, expectedRevision: null, policy: { ...structuredClone(policy), revision: 1 } });
    const receipt = store.commit({ kind: "system", causeId: "initial" }, c);
    autoProvisionMissionVault(order);
    return receipt;
  }

  function reviewRoot(issuer: G.Endpoint, ruling: G.Ruling) {
    const s = store.snapshot();
    const root = s.orders.get(ruling.target.orderId);
    const report = s.reports.get(ruling.target.reportId);
    if (!root || root.order.parent || !report || !canonicalDeepEqual(root.order.issuer, issuer)) {
      throw new Error("根任务签收人或报告不匹配");
    }
    if (policyFor(root.order.id)?.humanFinalReview === true) {
      throw new Error("该任务要求人工终审，根报告必须由用户签收");
    }
    const { child } = reviewReport(root, report, ruling);
    const id = "review/" + report.id;
    const c = batch(domain, id, sha256Hex(canonicalJson(ruling)), child);
    c.rulings.push(ruling);
    c.consumedIds = [...s.messages.values()].filter((m) => !s.consumed.has(m.id) &&
      m.orderId === root.order.id && canonicalDeepEqual(m.to, issuer)).map((m) => m.id);
    const receipt = store.commit({ kind: "system", causeId: id }, c);
    if (report.final && ruling.decision.kind === "accept") {
      autoDistillAcceptedRoot(root.order.id);
    }
    return receipt;
  }

  /**
   * 用户/助手根开单：根任务由助手会话直接负责，策略与任务同批落库。
   * - 默认保持既有单根保护（`active_root_exists`）；
   * - 显式传 `allowConcurrent: true` 时允许同一会话最多并行运行 `MAX_CONCURRENT_ROOT_ORDERS` 个根任务；
   * - 创建后自动初始化 `missions/<orderId>/` 任务知识架。
   */
  function start(threadId: string, input: {
    objective: string;
    criteria: G.Order["criteria"];
    limits?: Partial<G.Limits>;
    deadlineMs?: number;
    mode: G.Order["mode"];
    policy: Omit<G.Policy, "revision">;
    idempotencyKey: string;
    supersede?: { orderId: string; expectedRevision: number; reason?: string };
    allowConcurrent?: boolean;
  }) {
    assertOpen();
    if (!threadId.trim() || !input.idempotencyKey.trim()) {
      throw new Error("请指定有效的会话、幂等键和期限");
    }
    if (input.deadlineMs !== undefined && (!isValidDeadlineMs(input.deadlineMs) || input.deadlineMs <= now())) {
      throw new Error("请指定有效的会话、幂等键和期限");
    }
    if (input.mode !== "proposal" && input.mode !== "bounded") throw new Error("不支持的任务模式");
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId };
    const id = "root_" + sha256Hex(canonicalJson([domain, threadId, input.idempotencyKey])).slice(0, 24);
    const existing = store.snapshot().orders.get(id);
    if (existing) {
      autoProvisionMissionVault(existing.order);
      return { orderId: id, revision: existing.order.revision };
    }
    const before = store.snapshot();
    const active = [...before.orders.values()].filter((write) =>
      !write.order.parent &&
      canonicalDeepEqual(write.order.issuer, issuer) &&
      canonicalDeepEqual(write.order.assignee, issuer) &&
      ["issued", "running", "awaiting_review"].includes(write.order.status)).map((write) => write.order);
    if (active.length > 0) {
      const sup = input.supersede;
      if (sup) {
        const targetRoot = active.find((order) => order.id === sup.orderId);
        if (!targetRoot) throw new Error("supersedeRoot 指定的根任务不是当前会话的活跃根任务");
        if (active.length > 1 && input.allowConcurrent !== true) {
          throw new Error(`当前会话仍有多个活跃根任务（${active.map((order) => order.id).join("、")}），请先逐一停止/取代后再开新单`);
        }
        if (targetRoot.revision !== sup.expectedRevision) throw new Error("supersedeRoot 的 expectedRevision 已变化，请刷新后重试");
      } else if (input.allowConcurrent === true) {
        if (active.length >= MAX_CONCURRENT_ROOT_ORDERS) {
          throw new Error(
            `当前会话并发活跃根任务已达安全上限 ${MAX_CONCURRENT_ROOT_ORDERS}（${active.map((o) => o.id).join("、")}），` +
            "请先完成或停止部分根任务后再并行开单",
          );
        }
      } else {
        throw new Error(
          `当前会话已有活跃根任务 ${active.map((order) => `${order.id}（${order.status}）`).join("、")}；` +
          "请先用 governance_revise_root 将新需求追加到现有根任务，或用 governance_start 携带 supersedeRoot 显式取代旧根任务；禁止静默并行开第二个根任务",
        );
      }
    }
    const limits: G.Limits = normalizeLimits(input.limits);
    const order: G.Order = {
      id,
      issuer,
      assignee: issuer,
      objective: input.objective,
      criteria: input.criteria,
      limits,
      ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs, deadlineSource: "user" as const } : {}),
      attempt: 1,
      revision: 1,
      mode: input.mode,
      policyRevision: 1,
      status: "issued",
    };
    validateOrder(order);
    if (input.supersede) {
      controlApi.control("assistant-supersede:" + threadId, {
        orderId: input.supersede.orderId,
        expectedRevision: input.supersede.expectedRevision,
        idempotencyKey: input.idempotencyKey + ":supersede:" + input.supersede.orderId,
        action: "stop",
        reason: input.supersede.reason?.trim() || "用户新需求显式取代旧根任务",
      });
    }
    const c = batch(
      domain,
      "start/" + id,
      sha256Hex(canonicalJson([order, input.policy])),
      { order, expectedRevision: null, steps: [], goals: [] },
    );
    if (isBudgetedOrder(order)) {
      c.ledger.push({ kind: "grant", entryId: id, accountId: id, approvalId: id, reservationId: id, micros: limits.costMicros });
    }
    c.policies.push({ orderId: id, expectedRevision: null, policy: { ...structuredClone(input.policy), revision: 1 } });
    store.commit({ kind: "system", causeId: "start/" + id }, c);
    autoProvisionMissionVault(order);
    return { orderId: id, revision: 1 };
  }

  /** 当前会话仍活跃的根任务摘要。 */
  function activeRoots(threadId: string) {
    assertOpen();
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId };
    const s = store.snapshot();
    return [...s.orders.values()].filter((write) =>
      !write.order.parent &&
      canonicalDeepEqual(write.order.issuer, issuer) &&
      canonicalDeepEqual(write.order.assignee, issuer) &&
      ["issued", "running", "awaiting_review"].includes(write.order.status)).map((write) => ({
      orderId: write.order.id,
      revision: write.order.revision,
      status: write.order.status,
      objective: write.order.objective,
      criteria: structuredClone(write.order.criteria),
      ...(write.order.deadlineMs !== undefined ? { deadlineMs: write.order.deadlineMs } : {}),
      ...(write.order.deadlineSource !== undefined ? { deadlineSource: write.order.deadlineSource } : {}),
      ...(write.order.blockedByDeadlineMs !== undefined ? { blockedByDeadlineMs: write.order.blockedByDeadlineMs } : {}),
      ...(write.order.activeReportId !== undefined ? { activeReportId: write.order.activeReportId } : {}),
      ...(write.order.hold !== undefined ? { hold: write.order.hold } : {}),
      requirements: structuredClone(write.order.requirements ?? []),
    }));
  }

  /** 向活跃根任务追加需求与可选新验收标准，并同步写入 `missions/<orderId>/constraints.md`。 */
  function amendRoot(threadId: string, input: {
    orderId: string;
    expectedRevision: number;
    requirement: string;
    criteria?: readonly { id: string; text: string }[];
    idempotencyKey: string;
  }) {
    assertOpen();
    if (!threadId.trim() || !input.idempotencyKey.trim() || !input.requirement?.trim()) {
      throw new Error("请指定有效的会话、幂等键与追加需求");
    }
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId };
    const s = store.snapshot();
    const target = s.orders.get(input.orderId);
    if (!target || target.order.parent || !canonicalDeepEqual(target.order.issuer, issuer) ||
        !canonicalDeepEqual(target.order.assignee, issuer)) {
      throw new Error("只能向本会话的根任务追加需求");
    }
    if (target.order.revision !== input.expectedRevision) throw new Error("根任务修订已变化，请刷新后重试");
    if (!["issued", "running"].includes(target.order.status)) {
      throw new Error(`根任务当前状态 ${target.order.status} 不能追加需求；请先签收/驳回，或显式停止/取代旧根任务`);
    }
    const extraCriteria = (input.criteria ?? []).map((criterion) => ({
      id: String(criterion?.id ?? "").trim(),
      text: String(criterion?.text ?? "").trim(),
    }));
    const existingIds = new Set(target.order.criteria.map((criterion) => criterion.id));
    for (const criterion of extraCriteria) {
      if (!criterion.id || !criterion.text) throw new Error("追加验收标准必须包含非空 id 和 text");
      if (existingIds.has(criterion.id)) throw new Error(`追加验收标准 id 与既有标准重复：${criterion.id}`);
      existingIds.add(criterion.id);
    }
    const actionId = "amend/" + input.idempotencyKey;
    const requirementId = "req_" + sha256Hex(canonicalJson(["requirement", input.orderId, input.idempotencyKey])).slice(0, 24);
    const existingRequirement = (target.order.requirements ?? []).find((item) => item.id === requirementId);
    const requirement: G.Requirement = existingRequirement ?? {
      kind: "requirement",
      id: requirementId,
      text: input.requirement.trim(),
    };
    const next = edit(target);
    if (!existingRequirement) next.order.requirements = [...(next.order.requirements ?? []), requirement];
    if (extraCriteria.length > 0) next.order.criteria = [...next.order.criteria, ...extraCriteria];
    next.idleTurns = 0;
    const c = batch(
      domain,
      actionId,
      sha256Hex(canonicalJson([input.orderId, input.expectedRevision, input.requirement, extraCriteria])),
      next,
    );
    if (!existingRequirement) {
      c.outgoing.push({
        id: actionId + "/message",
        from: { ...domain, kind: "system", actionId },
        to: next.order.assignee,
        orderId: next.order.id,
        attempt: next.order.attempt,
        idempotencyKey: actionId + "/message",
        payload: requirement,
      });
    }
    const receipt = store.commit({ kind: "system", causeId: actionId }, c);
    if (workspace.vault) {
      try {
        appendMissionConstraint(workspace.vault, {
          rootOrderId: next.order.id,
          graphId: domain.rootGraphId,
          branchId: domain.branchId,
          order: next.order,
          sourceLabel: "reviseRoot / assistant",
          text: requirement.text,
          entryId: `revise:${requirement.id}`,
          ...(extraCriteria.length > 0 ? { extraCriteria } : {}),
          nowMs: now(),
        });
      } catch {
        /* ignore vault errors */
      }
    }
    return receipt;
  }

  /** 显式停止/取代本会话的根任务。 */
  function stopRoot(threadId: string, input: {
    orderId: string;
    expectedRevision: number;
    reason: string;
    idempotencyKey: string;
    action?: "stop" | "supersede";
  }) {
    assertOpen();
    if (!input.reason.trim()) throw new Error("请说明停止或取代原因");
    const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId };
    const target = store.snapshot().orders.get(input.orderId);
    if (!target || target.order.parent || !canonicalDeepEqual(target.order.issuer, issuer) ||
        !canonicalDeepEqual(target.order.assignee, issuer)) {
      throw new Error("只能停止本会话的根任务");
    }
    return controlApi.control("assistant-stop:" + threadId, {
      orderId: input.orderId,
      expectedRevision: input.expectedRevision,
      idempotencyKey: input.idempotencyKey,
      action: "stop",
      reason: input.action === "supersede" ? `显式取代：${input.reason.trim()}` : input.reason.trim(),
    });
  }

  /** 用户/助手根调整根任务策略：同批推进自身与受影响子树的 policyRevision。 */
  function userPolicy(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    expectedPolicyRevision: number;
    policy: Omit<G.Policy, "revision">;
  }) {
    assertOpen();
    if (!m.idempotencyKey.trim()) throw new Error("缺少幂等键");
    const target = userBase(m.orderId, m.expectedRevision, m.idempotencyKey);
    if (target.order.parent) throw new Error("只能调整根任务的策略，子任务请走权限申请");
    const s = store.snapshot();
    const own = s.policies.get(target.order.id);
    if (!own) throw new Error("任务没有自己的策略记录，无法调整");
    if (target.order.policyRevision !== own.revision) throw new Error("任务策略版本与记录不一致，请重新核对");
    if (own.revision !== m.expectedPolicyRevision) throw new Error("策略修订冲突，请刷新后再调整");
    const revisionNum = own.revision + 1;
    const policy: G.Policy = { ...structuredClone(m.policy), revision: revisionNum };
    const primary = edit(target);
    primary.order.policyRevision = revisionNum;
    const c = batch(
      domain,
      m.idempotencyKey,
      sha256Hex(canonicalJson([m.orderId, m.expectedRevision, m.expectedPolicyRevision, m.policy])),
      primary,
    );
    for (const id of policyRevisionTargets(s, target.order.id)) {
      if (id === primary.order.id) continue;
      const current = s.orders.get(id);
      if (!current || ["accepted", "cancelled", "superseded"].includes(current.order.status)) continue;
      const next = edit(current);
      next.order.policyRevision = revisionNum;
      c.writes.push(next);
    }
    c.policies.push({ orderId: target.order.id, expectedRevision: own.revision, policy });
    return store.commit({ kind: "user", sessionRef }, c);
  }

  /** 用户签收报告：默认只签根任务；人工终审任务允许用户直接签收子报告。 */
  function userReview(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    target: G.ReviewTarget;
    decision: G.Decision;
  }) {
    assertOpen();
    if (m.target.orderId !== m.orderId) throw new Error("验收目标与任务不一致");
    const root = userBase(m.orderId, m.expectedRevision, m.idempotencyKey);
    const s = store.snapshot();
    const report = s.reports.get(m.target.reportId);
    const finalReview = policyFor(root.order.id)?.humanFinalReview === true;
    if (!report || (root.order.parent && !finalReview)) throw new Error("只能签收根任务的有效报告");
    if (report.final) {
      if (root.order.status !== "awaiting_review" || root.order.activeReportId !== report.id) {
        throw new Error("报告已变化，请刷新后再验收");
      }
    } else if (root.order.status !== "running") {
      throw new Error("阶段汇报已失效，请刷新后再批阅");
    }
    const parentRef = root.order.parent;
    const superior = parentRef ? s.orders.get(parentRef.orderId) : undefined;
    if (parentRef && !superior) throw new Error("找不到上级任务，无法签收子报告");
    const ruling: G.Ruling = { target: m.target, decision: m.decision };
    const { child, parent } = reviewReport(root, report, ruling, superior);
    const c = batch(domain, m.idempotencyKey, sha256Hex(canonicalJson([m.orderId, m.expectedRevision, ruling])), child);
    if (parent) {
      c.writes.push(parent);
      if (report.final && m.decision.kind === "accept" && isBudgetedOrder(root.order) &&
          s.ledger.accounts.has(root.order.id)) {
        const model = queries.modelAccount(root.order.id);
        accountChildModelSpend(s, c, root.order.id, model?.directSpent ?? 0);
        settleChild(s, c, root.order.id, model);
      }
    }
    c.rulings.push(ruling);
    if (!report.final || m.decision.kind !== "accept") {
      const msgId = m.idempotencyKey + "/message";
      c.outgoing.push({
        id: msgId,
        from: { ...domain, kind: "system", actionId: m.idempotencyKey },
        to: child.order.assignee,
        orderId: child.order.id,
        attempt: child.order.attempt,
        ...(child.order.parent ? { parentOrderId: child.order.parent.orderId, planStepId: child.order.parent.stepId } : {}),
        idempotencyKey: msgId,
        payload: ruling,
      });
    }
    c.consumedIds = [...s.messages.values()].filter((x) => !s.consumed.has(x.id) &&
      x.orderId === root.order.id && canonicalDeepEqual(x.to, root.order.issuer) &&
      (report.final || ("id" in x.payload && x.payload.id === report.id))).map((x) => x.id);
    const receipt = store.commit({ kind: "user", sessionRef }, c);
    if (!root.order.parent && report.final && m.decision.kind === "accept") {
      autoDistillAcceptedRoot(root.order.id);
    }
    return receipt;
  }

  /** 用户决定待决申请：只能决定发给用户的申请，或已显式接管的任务链上的申请。 */
  function userResolve(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    resolution: G.Resolution;
  }) {
    assertOpen();
    userBase(m.orderId, m.expectedRevision, m.idempotencyKey);
    if (!isRecord(m.resolution)) throw new Error("决定内容不完整");
    const s = store.snapshot();
    const old = s.requests.get(String(m.resolution.requestId));
    if (!old || old.state !== "pending") throw new Error("申请已决定或失效，不能重复决定");
    if (old.orderId !== m.orderId) throw new Error("申请与目标任务不一致，请刷新后再决定");
    const requester = s.orders.get(old.orderId);
    if (!requester) throw new Error("申请对应的任务不存在");
    if (old.recipient !== "user" && !takenOverByUser(s, old.orderId)) {
      throw new Error("只有发给用户的申请可直接决定；如需代决定请先接管该任务");
    }
    const parentRef = requester.order.parent;
    const parent = parentRef ? s.orders.get(parentRef.orderId) : undefined;
    const options: NonNullable<Parameters<typeof resolveRequest>[3]> = {
      userAuthorized: true,
      orderAttempt: requester.order.attempt,
    };
    if (old.input.kind === "budget" && parent) {
      const balance = s.ledger.accounts.get(parent.order.id);
      if (!balance) throw new Error("缺少上级余额，无法决定预算申请");
      if (m.resolution.outcome === "approve") {
        const unified = unifiedAccount(balance, queries.modelAccount(parent.order.id));
        if (unified.available <= 0) {
          throw new Error(
            `上级任务统一可用额 ${unified.available} 微美元（债务 ${unified.debtMicros}），不能再批准预算追加`,
          );
        }
        const plan = planDelegationReservation(unified.available, old.input.additionalMicros);
        if (!plan.ok) throw new Error(`预算追加超过可预留额度：${plan.reason}`);
        options.parentBalance = { ...balance, available: unified.available };
      } else {
        options.parentBalance = balance;
      }
    }
    if (old.input.kind === "permission") {
      options.grantablePrefabIds = permissionCeiling(s, requester, queries.allPrefabIds());
    }
    let preview: G.ScopePreview | undefined;
    if (old.input.kind === "graph" && m.resolution.outcome === "approve") {
      preview = checkPreview({ domain, revision, graph: topology, derive: kernel.derive, authorize: kernel.authorize }, s, old);
      options.preview = { previewRef: old.input.previewRef, expected: old.input.expected };
    }
    const decision = resolveRequest(old, "user", m.resolution, options);
    const primary = edit(parent ?? requester);
    const c = batch(
      domain,
      m.idempotencyKey,
      sha256Hex(canonicalJson([m.orderId, m.expectedRevision, old.id, m.resolution])),
      primary,
    );
    applyDecision(domain, s, c, primary, old, decision, preview, { kind: "system", actionId: m.idempotencyKey });
    c.receipt.ref = old.id;
    return store.commit({ kind: "user", sessionRef }, c);
  }

  /** 用户对根任务提交申请；接收者固定为助手根。 */
  function userRequest(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    input: G.RequestInput;
  }) {
    assertOpen();
    const current = userBase(m.orderId, m.expectedRevision, m.idempotencyKey);
    if (current.order.parent) throw new Error("用户申请只能提交到根任务");
    const s = store.snapshot();
    const prior = s.requests.get(requestIdFor(m.idempotencyKey));
    const record = createRequest(current, "user", m.input, m.idempotencyKey, {
      ...(prior ? { prior } : {}),
      ...(current.order.issuer.kind === "assistant" ? { allowedPrefabIds: queries.allPrefabIds() } : {}),
    });
    const primary = edit(current);
    const c = batch(
      domain,
      m.idempotencyKey,
      sha256Hex(canonicalJson([m.orderId, m.expectedRevision, m.input])),
      primary,
    );
    c.requests.push(record);
    if (record.recipient !== "user") {
      c.outgoing.push({
        id: m.idempotencyKey + "/message",
        from: { ...domain, kind: "system", actionId: m.idempotencyKey },
        to: record.recipient,
        orderId: current.order.id,
        attempt: current.order.attempt,
        idempotencyKey: m.idempotencyKey + "/message",
        payload: record,
      });
    }
    c.receipt.ref = record.id;
    return store.commit({ kind: "user", sessionRef }, c);
  }

  return {
    issue,
    reviewRoot,
    start,
    activeRoots,
    amendRoot,
    stopRoot,
    userPolicy,
    userReview,
    userResolve,
    userRequest,
    postBoardMessage: boardOps.postBoardMessage,
    amendOrder: boardOps.amendOrder,
    landWorktree: worktreeOps.landWorktree,
    discardWorktree: worktreeOps.discardWorktree,
    collectOrderWorktreeSummary: worktreeOps.collectOrderWorktreeSummary,
    collectWorktreeDiff: worktreeOps.collectWorktreeDiff,
    landOrderWorktrees: worktreeOps.landOrderWorktrees,
  };
}
