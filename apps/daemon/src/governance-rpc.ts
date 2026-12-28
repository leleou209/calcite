/**
 * 治理域 RPC 适配器（G18 + SW-1/2/3 + Mission Vault / Worktree Land Order）。
 *
 * 参数校验、错误映射与 ActionView 投影已拆至 `governance/host/rpc-parsers.ts`，
 * 保持每文件 <= 800 行且完全强类型。
 */
import { canonicalJson, sha256Hex, type Governance as G } from "@calcite/contract";
import { RpcNotConfiguredError } from "@calcite/rpc";
import type { BoardMessage } from "./governance/board.ts";
import type { ModelCallRecord, ModelCallUsage } from "./governance/budget.ts";
import type { TaskDelegationAuditView } from "./governance/delegation-brief.ts";
import type { EphemeralWorkerRecord } from "./governance/ephemeral-pool.ts";
import type {
  MissionCabinetView,
  MissionVaultReadResult,
  MissionVaultUpdateInput,
  MissionVaultUpdateResult,
} from "./governance/mission-vault.ts";
import type { Projection } from "./governance/store.ts";
import type {
  AmendOrderInput,
  AmendOrderResult,
  OrderCostMeter,
  OrderWorktreeDiffSummary,
  OrderWorktreeLandResult,
  PostBoardMessageInput,
  PostBoardMessageResult,
  WorktreeDiscardHostResult,
  WorktreeLandHostResult,
} from "./governance/host/host-types.ts";
import {
  actionView,
  conflict,
  contentHash,
  forbidden,
  GovernanceRpcError,
  host,
  messageOf,
  notFound,
  paramsOf,
  parseAction,
  parseAmendOrder,
  parseBoardPost,
  parseControl,
  parseMissionVaultRead,
  parseMissionVaultUpdate,
  parsePolicyMutation,
  parseReconcileModelCall,
  parseRequest,
  parseResolve,
  parseReview,
  parseStart,
  parseSteer,
  parseTimeline,
  parseView,
  parseWorktreeLandOrder,
  parseWorktreeOp,
  requireOrder,
  startActionResultKey,
  startReceiptKey,
  translateHostError,
  unprocessable,
  userReceiptKey,
} from "./governance/host/rpc-parsers.ts";

export { GovernanceRpcError };

export interface GovernanceSignReceipt {
  actionId: string;
  orderId: string;
  revision: number;
  outcome: G.Receipt["outcome"];
  kind: "user.sign";
  ref?: string;
}

export type GovernanceViewWithReceipts = G.View & {
  receipts?: Record<string, GovernanceSignReceipt>;
  delegationAuditByOrder?: Record<string, TaskDelegationAuditView>;
  boardMessages?: BoardMessage[];
  ephemeralWorkers?: EphemeralWorkerRecord[];
  missionCabinet?: MissionCabinetView;
  missionCabinetsByOrder?: Record<string, MissionCabinetView>;
  orderWorktreeSummary?: OrderWorktreeDiffSummary;
  orderCostByOrder?: Record<string, OrderCostMeter>;
};

export interface GovernanceTeam {
  snapshot(): Projection;
  start(threadId: string, input: {
    objective: string;
    criteria: G.Order["criteria"];
    limits?: Partial<G.Limits>;
    deadlineMs?: number;
    mode: G.Order["mode"];
    policy: Omit<G.Policy, "revision">;
    idempotencyKey: string;
    allowConcurrent?: boolean;
  }): { orderId: string; revision: number };
  view(options?: { orderId?: string; cursor?: string; limit?: number }): GovernanceViewWithReceipts;
  control(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    reason: string;
  } & (
    | { action: "pause" | "resume" | "stop" | "takeover" }
    | { action: "setDeadline"; deadlineMs: number | null; resumeAfterChange: boolean; includeLegacyChildren?: boolean }
  )): G.Receipt;
  userReview(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    target: G.ReviewTarget;
    decision: G.Decision;
  }): G.Receipt;
  userResolve(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    resolution: G.Resolution;
  }): G.Receipt;
  userPolicy(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    expectedPolicyRevision: number;
    policy: Omit<G.Policy, "revision">;
  }): G.Receipt;
  userRequest(sessionRef: string, m: {
    orderId: string;
    expectedRevision: number;
    idempotencyKey: string;
    input: G.RequestInput;
  }): G.Receipt;
  reconcileModelCall?(input: {
    callId: string;
    actualMicros?: number;
    usage?: ModelCallUsage;
    reason?: string;
    resolution?: "settle" | "release";
  }): { changed: boolean; record?: ModelCallRecord; reason?: string };
  modelCallRecords?(): ModelCallRecord[];
  postBoardMessage?(input: PostBoardMessageInput): PostBoardMessageResult;
  amendOrder?(input: AmendOrderInput): AmendOrderResult;
  landWorktree?(runId: string): Promise<WorktreeLandHostResult>;
  discardWorktree?(runId: string): Promise<WorktreeDiscardHostResult>;
  landOrderWorktrees?(input: { orderId?: string; orderIds?: readonly string[] }): Promise<OrderWorktreeLandResult>;
  readMissionVault?(input: { orderId: string; file?: string }): MissionVaultReadResult;
  updateMissionVault?(input: MissionVaultUpdateInput & { orderId: string }): MissionVaultUpdateResult;
}

export interface GovernanceChanged {
  rootGraphId: string;
  branchId: string;
  seq: number;
  orderId: string;
  revision: number;
}

export interface GovernanceRpcDeps {
  workspaceDir(): string;
  teamFor(domain: G.Domain): Promise<GovernanceTeam>;
  hasGraph(rootGraphId: string): boolean;
  hasThread(threadId: string, domain: G.Domain): boolean;
  publish?(event: GovernanceChanged): void;
  readTimeline?(input: {
    rootGraphId: string;
    branchId: string;
    orderId?: string;
    limit?: number;
  }): unknown[];
  steerOrder?(input: {
    rootGraphId: string;
    branchId: string;
    orderId: string;
    message: string;
    sender?: string;
  }): Promise<{
    orderId: string;
    delivered: "live" | "queued";
    queuedCount: number;
    at: number;
  }>;
  landWorktree?(input: G.Domain & { runId: string }): Promise<WorktreeLandHostResult>;
  discardWorktree?(input: G.Domain & { runId: string }): Promise<WorktreeDiscardHostResult>;
  landOrderWorktrees?(input: G.Domain & { orderId?: string; orderIds?: string[] }): Promise<OrderWorktreeLandResult>;
}

export interface GovernanceRpcExtendedMethods {
  landOrderWorktrees(raw: unknown): Promise<G.Domain & OrderWorktreeLandResult>;
  missionVaultRead(raw: unknown): Promise<G.Domain & MissionVaultReadResult>;
  missionVaultUpdate(raw: unknown): Promise<G.Domain & MissionVaultUpdateResult>;
}

export type GovernanceRpcService = GovernanceRpcExtendedMethods & {
  start(raw: unknown): Promise<{ orderId: string; revision: number }>;
  view(raw: unknown): Promise<GovernanceViewWithReceipts>;
  control(raw: unknown): Promise<G.Receipt>;
  review(raw: unknown): Promise<G.Receipt>;
  request(raw: unknown): Promise<G.Receipt>;
  resolve(raw: unknown): Promise<G.Receipt>;
  policy(raw: unknown): Promise<G.Receipt>;
  action(raw: unknown): Promise<G.ActionView>;
  reconcileModelCall(raw: unknown): Promise<{ changed: boolean; record?: ModelCallRecord; reason?: string }>;
  timeline(raw: unknown): Promise<{ rootGraphId: string; branchId: string; orderId?: string; entries: unknown[] }>;
  steer(raw: unknown): Promise<{
    rootGraphId: string;
    branchId: string;
    orderId: string;
    delivered: "live" | "queued";
    queuedCount: number;
    at: number;
  }>;
  boardPost(raw: unknown): Promise<{ message: BoardMessage; wokenOrderIds: string[]; seq: number }>;
  amendOrder(raw: unknown): Promise<{ orderId: string; revision: number; seq: number }>;
  landWorktree(raw: unknown): Promise<G.Domain & WorktreeLandHostResult>;
  discardWorktree(raw: unknown): Promise<G.Domain & WorktreeDiscardHostResult>;
};

export function isExtendedGovernanceRpc(port: object): port is GovernanceRpcExtendedMethods {
  const candidate = port as Partial<GovernanceRpcExtendedMethods>;
  return (
    typeof candidate.landOrderWorktrees === "function" &&
    typeof candidate.missionVaultRead === "function" &&
    typeof candidate.missionVaultUpdate === "function"
  );
}

export function createGovernanceRpc(deps: GovernanceRpcDeps): GovernanceRpcService {
  const startResults = new Map<string, G.Receipt>();

  function sessionRef(): string {
    return `rpc:${sha256Hex(canonicalJson(["calcite.governance-rpc.v1", deps.workspaceDir()])).slice(0, 32)}`;
  }

  async function resolveTeam(domain: G.Domain): Promise<GovernanceTeam> {
    let exists = false;
    try {
      exists = deps.hasGraph(domain.rootGraphId);
    } catch (err) {
      throw unprocessable(`无法读取根图：${messageOf(err)}`);
    }
    if (!exists) throw notFound(`根图不存在或不属于当前工作区：${domain.rootGraphId}`);
    try {
      return await deps.teamFor(domain);
    } catch (err) {
      if (err instanceof GovernanceRpcError) throw err;
      const message = messageOf(err);
      if (/不存在|请重新选择|已切换/.test(message)) throw notFound(message);
      if (/写入权|其他工作区实例/.test(message)) throw conflict(message);
      throw err;
    }
  }

  function replay(state: Projection, session: string, actionId: string, requestHash: string): G.Receipt | undefined {
    const entry = state.receipts.get(userReceiptKey(session, actionId));
    if (entry === undefined) return undefined;
    if (entry.hash !== requestHash) {
      throw conflict(`同一动作编号的请求内容不一致，请换用新的幂等键：${actionId}`);
    }
    return structuredClone(entry.receipt);
  }

  function publishChanged(domain: G.Domain, team: GovernanceTeam, receipt: G.Receipt): void {
    if (deps.publish === undefined) return;
    try {
      deps.publish({
        rootGraphId: domain.rootGraphId,
        branchId: domain.branchId,
        seq: team.snapshot().receipts.size,
        orderId: receipt.orderId,
        revision: receipt.revision,
      });
    } catch {
      /* 事务已提交，通知失败不回滚 */
    }
  }

  return {
    async start(raw) {
      const input = parseStart(paramsOf(raw));
      const team = await resolveTeam(input);
      const domain: G.Domain = { rootGraphId: input.rootGraphId, branchId: input.branchId };
      let threadExists = false;
      try {
        threadExists = deps.hasThread(input.threadId, domain);
      } catch (err) {
        throw unprocessable(`无法读取助手会话：${messageOf(err)}`);
      }
      if (!threadExists) throw notFound(`助手会话不存在或不属于当前域：${input.threadId}`);
      const session = sessionRef();
      const result = host(() => team.start(input.threadId, {
        objective: input.objective,
        criteria: input.criteria,
        limits: input.limits,
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
        mode: input.mode,
        policy: input.policy,
        idempotencyKey: input.idempotencyKey,
        ...(input.allowConcurrent !== undefined ? { allowConcurrent: input.allowConcurrent } : {}),
      }));

      const state = team.snapshot();
      const issuer: G.Endpoint = { ...domain, kind: "assistant", threadId: input.threadId };
      const order: G.Order = {
        id: result.orderId,
        issuer,
        assignee: issuer,
        objective: input.objective,
        criteria: input.criteria,
        limits: input.limits as G.Limits,
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs, deadlineSource: "user" as const } : {}),
        attempt: 1,
        revision: 1,
        mode: input.mode,
        policyRevision: 1,
        status: "issued",
      };
      const stored = state.receipts.get(startReceiptKey(result.orderId));
      if (stored !== undefined && stored.hash !== contentHash([order, input.policy])) {
        throw conflict("同一幂等键对应的启动内容不一致，请换用新的幂等键");
      }
      const receipt = stored?.receipt ?? {
        actionId: `start/${result.orderId}`,
        orderId: result.orderId,
        revision: result.revision,
        outcome: "applied" as const,
      };
      startResults.set(startActionResultKey(domain, session, input.idempotencyKey), structuredClone(receipt));
      publishChanged(domain, team, receipt);
      return { orderId: result.orderId, revision: result.revision };
    },

    async view(raw) {
      const p = parseView(paramsOf(raw));
      const team = await resolveTeam(p.domain);
      if (p.options.orderId !== undefined && !team.snapshot().orders.has(p.options.orderId)) {
        throw notFound(`任务不存在或不属于该域：${p.options.orderId}`);
      }
      const view = host(() => team.view(p.options));
      if (p.previewRef === undefined) return view;
      const preview = view.previews[p.previewRef];
      if (preview === undefined) throw notFound(`预演不存在：${p.previewRef}`);
      return { ...view, previews: { [p.previewRef]: preview } };
    },

    async control(raw) {
      const p = parseControl(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      const state = team.snapshot();
      const controlHash = p.action === "setDeadline"
        ? contentHash([p.orderId, p.expectedRevision, p.action, p.deadlineMs, p.resumeAfterChange, p.includeLegacyChildren === true, p.reason])
        : contentHash([p.orderId, p.expectedRevision, p.action, p.reason]);
      const prior = replay(state, session, p.idempotencyKey, controlHash);
      if (prior !== undefined) return prior;
      const order = requireOrder(state, p.orderId);
      if (order.order.revision !== p.expectedRevision) throw conflict(`任务 ${p.orderId} 修订已变化，请刷新后再操作`);
      const receipt = host(() => team.control(session, p.action === "setDeadline"
        ? {
            orderId: p.orderId,
            expectedRevision: p.expectedRevision,
            idempotencyKey: p.idempotencyKey,
            action: "setDeadline",
            deadlineMs: p.deadlineMs,
            resumeAfterChange: p.resumeAfterChange,
            ...(p.includeLegacyChildren !== undefined ? { includeLegacyChildren: p.includeLegacyChildren } : {}),
            reason: p.reason,
          }
        : {
            orderId: p.orderId,
            expectedRevision: p.expectedRevision,
            idempotencyKey: p.idempotencyKey,
            action: p.action,
            reason: p.reason,
          }));
      publishChanged(p, team, receipt);
      return receipt;
    },

    async review(raw) {
      const p = parseReview(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      const target: G.ReviewTarget = {
        orderId: p.orderId, attempt: p.attempt, reportId: p.reportId,
        reportSeq: p.reportSeq, expectedRevision: p.expectedRevision,
      };
      const ruling: G.Ruling = { target, decision: p.decision };
      const state = team.snapshot();
      const prior = replay(state, session, p.idempotencyKey, contentHash([p.orderId, p.expectedRevision, ruling]));
      if (prior !== undefined) return prior;
      const order = requireOrder(state, p.orderId);
      if (order.order.revision !== p.expectedRevision) throw conflict(`任务 ${p.orderId} 修订已变化，请刷新后再验收`);
      const report = state.reports.get(p.reportId);
      if (report === undefined) throw notFound(`报告不存在：${p.reportId}`);
      const active = report.final
        ? order.order.status === "awaiting_review" && order.order.activeReportId === p.reportId
        : order.order.status === "running" && report.kind !== "progress";
      if (!active || report.orderId !== p.orderId || report.seq !== p.reportSeq || report.attempt !== p.attempt) {
        throw conflict("报告已变化，请刷新后再验收");
      }
      const receipt = host(() => team.userReview(session, {
        orderId: p.orderId, expectedRevision: p.expectedRevision, idempotencyKey: p.idempotencyKey, target, decision: p.decision,
      }));
      publishChanged(p, team, receipt);
      return receipt;
    },

    async request(raw) {
      const p = parseRequest(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      const state = team.snapshot();
      const prior = replay(state, session, p.idempotencyKey, contentHash([p.orderId, p.expectedRevision, p.input]));
      if (prior !== undefined) return prior;
      const order = requireOrder(state, p.orderId);
      if (order.order.revision !== p.expectedRevision) throw conflict(`任务 ${p.orderId} 修订已变化，请刷新后再提交申请`);
      const receipt = host(() => team.userRequest(session, {
        orderId: p.orderId, expectedRevision: p.expectedRevision, idempotencyKey: p.idempotencyKey, input: p.input,
      }));
      publishChanged(p, team, receipt);
      return receipt;
    },

    async resolve(raw) {
      const p = parseResolve(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      const state = team.snapshot();
      const request = state.requests.get(p.resolution.requestId);
      if (request === undefined) throw notFound(`申请不存在：${p.resolution.requestId}`);
      if (request.orderId !== p.orderId) throw conflict(`申请 ${request.id} 不属于任务 ${p.orderId}，请刷新后再决定`);
      const prior = replay(state, session, p.idempotencyKey, contentHash([p.orderId, p.expectedRevision, request.id, p.resolution]));
      if (prior !== undefined) return prior;
      const order = requireOrder(state, p.orderId);
      if (order.order.revision !== p.expectedRevision) throw conflict(`任务 ${p.orderId} 修订已变化，请刷新后再决定`);
      if (request.state !== "pending") throw conflict("申请已决定或失效，不能重复决定");
      if (request.revision !== p.resolution.expectedRequestRevision) throw conflict("申请版本已变化，请刷新后再决定");
      if (request.digest !== p.resolution.digest) throw conflict("申请摘要不一致，请刷新后重新核对");
      const receipt = host(() => team.userResolve(session, {
        orderId: p.orderId, expectedRevision: p.expectedRevision, idempotencyKey: p.idempotencyKey, resolution: p.resolution,
      }));
      publishChanged(p, team, receipt);
      return receipt;
    },

    async policy(raw) {
      const p = parsePolicyMutation(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      const state = team.snapshot();
      const prior = replay(state, session, p.idempotencyKey, contentHash([p.orderId, p.expectedRevision, p.expectedPolicyRevision, p.policy]));
      if (prior !== undefined) return prior;
      const order = requireOrder(state, p.orderId);
      if (order.order.revision !== p.expectedRevision) throw conflict(`任务 ${p.orderId} 修订已变化，请刷新后再调整策略`);
      if (order.order.parent) throw forbidden("只能调整根任务的策略，子任务请走权限申请");
      const current = state.policies.get(p.orderId);
      if (current === undefined) throw notFound(`任务没有自己的策略记录：${p.orderId}`);
      if (current.revision !== p.expectedPolicyRevision) throw conflict("策略修订冲突，请刷新后再调整");
      const receipt = host(() => team.userPolicy(session, {
        orderId: p.orderId, expectedRevision: p.expectedRevision, idempotencyKey: p.idempotencyKey,
        expectedPolicyRevision: p.expectedPolicyRevision, policy: p.policy,
      }));
      publishChanged(p, team, receipt);
      return receipt;
    },

    async action(raw) {
      const p = parseAction(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      const state = team.snapshot();
      const receipt = state.receipts.get(userReceiptKey(session, p.idempotencyKey))?.receipt ??
        startResults.get(startActionResultKey(p, session, p.idempotencyKey));
      if (receipt === undefined) {
        throw notFound(`未找到动作回执：${p.idempotencyKey}（进程重启后请用同一幂等键重放 start，或重新读取视图）`);
      }
      return actionView(state, receipt);
    },

    async reconcileModelCall(raw) {
      const p = parseReconcileModelCall(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      if (typeof team.reconcileModelCall !== "function") throw new RpcNotConfiguredError("governance.reconcile_model_call");
      const state = team.snapshot();
      if (typeof team.modelCallRecords === "function") {
        const record = team.modelCallRecords().find((item) => item.callId === p.callId);
        if (record === undefined) throw notFound(`未找到模型调用记录：${p.callId}`);
        const belongsToOrder = state.orders.has(record.accountId);
        const belongsToSession = record.accountId.startsWith("session:") && deps.hasThread(record.accountId.slice("session:".length), p);
        if (!belongsToOrder && !belongsToSession) throw notFound(`模型调用记录不属于当前域：${p.callId}`);
      }
      const result = host(() => team.reconcileModelCall!({
        callId: p.callId,
        ...(p.actualMicros !== undefined ? { actualMicros: p.actualMicros } : {}),
        ...(p.usage !== undefined ? { usage: p.usage } : {}),
        ...(p.resolution !== undefined ? { resolution: p.resolution } : {}),
        reason: p.reason ? `${p.reason} (${session})` : `rpc-reconcile (${session})`,
      }));
      if (result.changed && result.record) {
        const order = state.orders.get(result.record.accountId)?.order;
        if (order) {
          publishChanged(p, team, { actionId: `reconcile:${p.callId}`, orderId: order.id, revision: order.revision, outcome: "applied" });
        }
      }
      return result;
    },

    async timeline(raw) {
      const p = parseTimeline(paramsOf(raw));
      const team = await resolveTeam(p);
      if (p.orderId !== undefined && !team.snapshot().orders.has(p.orderId)) {
        throw notFound(`任务不存在或不属于该域：${p.orderId}`);
      }
      const entries = deps.readTimeline
        ? host(() => deps.readTimeline!({
            rootGraphId: p.rootGraphId, branchId: p.branchId,
            ...(p.orderId !== undefined ? { orderId: p.orderId } : {}),
            ...(p.limit !== undefined ? { limit: p.limit } : {}),
          }))
        : [];
      return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...(p.orderId !== undefined ? { orderId: p.orderId } : {}), entries };
    },

    async steer(raw) {
      const p = parseSteer(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      if (!team.snapshot().orders.has(p.orderId)) throw notFound(`任务不存在或不属于该域：${p.orderId}`);
      if (typeof deps.steerOrder !== "function") throw new RpcNotConfiguredError("governance.steer");
      try {
        const res = await deps.steerOrder({ rootGraphId: p.rootGraphId, branchId: p.branchId, orderId: p.orderId, message: p.message, sender: session });
        return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
      } catch (err) {
        throw translateHostError(err);
      }
    },

    async boardPost(raw) {
      const p = parseBoardPost(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      if (p.orderId !== undefined && !team.snapshot().orders.has(p.orderId)) {
        throw notFound(`任务不存在或不属于该域：${p.orderId}`);
      }
      if (typeof team.postBoardMessage !== "function") throw new RpcNotConfiguredError("governance.board_post");
      const res = host(() => team.postBoardMessage!({
        rootGraphId: p.rootGraphId,
        branchId: p.branchId,
        ...(p.orderId !== undefined ? { orderId: p.orderId } : {}),
        kind: p.kind,
        body: p.body,
        mentions: p.mentions,
        ...(p.attachments !== undefined ? { attachments: p.attachments } : {}),
        ...(p.idempotencyKey !== undefined ? { idempotencyKey: p.idempotencyKey } : {}),
        from: { kind: "user", id: session, label: "用户" },
      }));
      const primaryOrderId = res.message.orderId ?? "__board__";
      const primaryRev = res.message.orderId ? (team.snapshot().orders.get(res.message.orderId)?.order.revision ?? 0) : 0;
      if (typeof deps.steerOrder === "function") {
        const steerTargets = new Set<string>(res.wokenOrderIds);
        if (p.orderId) {
          const targetOrd = team.snapshot().orders.get(p.orderId)?.order;
          if (targetOrd && (targetOrd.status === "running" || targetOrd.status === "issued")) steerTargets.add(p.orderId);
        }
        const steerText = `[Board @${res.message.from.label} (${res.message.kind})]: ${p.body}`;
        for (const targetOrderId of steerTargets) {
          void deps.steerOrder({
            rootGraphId: p.rootGraphId, branchId: p.branchId, orderId: targetOrderId, message: steerText, sender: session,
          }).catch(() => undefined);
        }
      }
      publishChanged(p, team, { actionId: `board_post/${res.message.id}`, orderId: primaryOrderId, revision: primaryRev, outcome: "applied", ref: res.message.id });
      return res;
    },

    async amendOrder(raw) {
      const p = parseAmendOrder(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      requireOrder(team.snapshot(), p.orderId);
      if (typeof team.amendOrder !== "function") throw new RpcNotConfiguredError("governance.amend_order");
      const res = host(() => team.amendOrder!({
        rootGraphId: p.rootGraphId, branchId: p.branchId, orderId: p.orderId, note: p.note,
        actor: { kind: "user", sessionRef: session },
        ...(p.expectedRevision !== undefined ? { expectedRevision: p.expectedRevision } : {}),
        ...(p.idempotencyKey !== undefined ? { idempotencyKey: p.idempotencyKey } : {}),
      }));
      publishChanged(p, team, res.receipt);
      return { orderId: res.orderId, revision: res.revision, seq: res.seq };
    },

    async landWorktree(raw) {
      const p = parseWorktreeOp(paramsOf(raw), "governance.land_worktree");
      const team = await resolveTeam(p);
      try {
        const res = typeof deps.landWorktree === "function"
          ? await deps.landWorktree(p)
          : typeof team.landWorktree === "function"
            ? await team.landWorktree(p.runId)
            : (() => { throw notFound(`找不到工作树租约：${p.runId}`); })();
        publishChanged(p, team, { actionId: `land_worktree/${p.runId}`, orderId: "__worktree__", revision: 0, outcome: "applied", ref: p.runId });
        return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
      } catch (err) {
        throw translateHostError(err);
      }
    },

    async discardWorktree(raw) {
      const p = parseWorktreeOp(paramsOf(raw), "governance.discard_worktree");
      const team = await resolveTeam(p);
      try {
        const res = typeof deps.discardWorktree === "function"
          ? await deps.discardWorktree(p)
          : typeof team.discardWorktree === "function"
            ? await team.discardWorktree(p.runId)
            : (() => { throw notFound(`找不到工作树租约：${p.runId}`); })();
        publishChanged(p, team, { actionId: `discard_worktree/${p.runId}`, orderId: "__worktree__", revision: 0, outcome: "applied", ref: p.runId });
        return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
      } catch (err) {
        throw translateHostError(err);
      }
    },

    async landOrderWorktrees(raw) {
      const p = parseWorktreeLandOrder(paramsOf(raw));
      const team = await resolveTeam(p);
      const state = team.snapshot();
      if (p.orderId !== undefined) requireOrder(state, p.orderId);
      for (const id of p.orderIds ?? []) requireOrder(state, id);
      try {
        const res = typeof deps.landOrderWorktrees === "function"
          ? await deps.landOrderWorktrees(p)
          : typeof team.landOrderWorktrees === "function"
            ? await team.landOrderWorktrees({
                ...(p.orderId !== undefined ? { orderId: p.orderId } : {}),
                ...(p.orderIds !== undefined ? { orderIds: p.orderIds } : {}),
              })
            : (() => { throw new RpcNotConfiguredError("governance.worktree_land_order"); })();
        const targetId = p.orderId ?? p.orderIds?.[0] ?? "__worktree__";
        const targetRev = state.orders.get(targetId)?.order.revision ?? 0;
        publishChanged(p, team, {
          actionId: `worktree_land_order/${targetId}`,
          orderId: targetId,
          revision: targetRev,
          outcome: "applied",
        });
        return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
      } catch (err) {
        throw translateHostError(err);
      }
    },

    async missionVaultRead(raw) {
      const p = parseMissionVaultRead(paramsOf(raw));
      const team = await resolveTeam(p);
      requireOrder(team.snapshot(), p.orderId);
      if (typeof team.readMissionVault !== "function") {
        throw new RpcNotConfiguredError("governance.mission_vault_read");
      }
      const res = host(() => team.readMissionVault!({
        orderId: p.orderId,
        ...(p.file !== undefined ? { file: p.file } : {}),
      }));
      return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
    },

    async missionVaultUpdate(raw) {
      const p = parseMissionVaultUpdate(paramsOf(raw));
      const team = await resolveTeam(p);
      const session = sessionRef();
      const order = requireOrder(team.snapshot(), p.orderId);
      if (typeof team.updateMissionVault !== "function") {
        throw new RpcNotConfiguredError("governance.mission_vault_update");
      }
      const res = host(() => team.updateMissionVault!({
        orderId: p.orderId,
        file: p.file,
        ...(p.content !== undefined ? { content: p.content } : {}),
        ...(p.appendText !== undefined ? { appendText: p.appendText } : {}),
        ...(p.mode !== undefined ? { mode: p.mode } : {}),
        ...(p.expectedRevision !== undefined ? { expectedRevision: p.expectedRevision } : {}),
        updatedBy: `user (${session})`,
      }));
      publishChanged(p, team, {
        actionId: `mission_vault_update/${res.file.path}@${res.file.revision}`,
        orderId: order.order.id,
        revision: order.order.revision,
        outcome: "applied",
        ref: res.file.path,
      });
      return { rootGraphId: p.rootGraphId, branchId: p.branchId, ...res };
    },
  };
}
