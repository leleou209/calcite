import { pinEscalation } from "./threads.ts";
import {
  canonicalDeepEqual,
  canonicalJson,
  effectiveReportKind,
  parseEscalationLink,
  parseHandoff,
  parseTaskReferences,
  parseWorkerTuning,
  REPORT_KINDS,
  sha256Hex,
  type CommanderDiffusionPolicy,
  type Governance as G,
  type GraphOp,
  type GraphTopologyDef,
} from "@calcite/contract";
import type { ScopePolicyView } from "@calcite/graph";
import type { ModelAccountSummary } from "./accounting.ts";
import type { BoardAttachment, BoardMessage, BoardMessageKind, BoardSender } from "./board.ts";
import type { EphemeralWorkerRecord, EphemeralWorkerSpawnSpec } from "./ephemeral-pool.ts";
import { isPoolStepAssignee, type WorkerProviderHealth } from "./load-balancer.ts";
import { acceptedRefs, delegate, edit, isBudgetedOrder, normalizeLimits, refreshSteps, reviewReport, submitReport } from "./order.ts";
import { check } from "./plan.ts";
import { previewRefFor } from "./preview.ts";
import { createRequest, parseRequestInput, requestIdFor, resolveRequest } from "./requests.ts";
import { planDelegationReservation } from "./run-budget.ts";
import { ancestorExpired, batch, type Projection, type Store } from "./store.ts";
import { selectReferences } from "./task-references.ts";
import { isRecord, parseIntents, unexpectedKey } from "./validate-input.ts";
import type { EphemeralStepSpec } from "./host/host-types.ts";
import {
  assertAllowedEphemeralPrefab,
  buildCommanderDelegation,
  DEFAULT_MAX_STEP_REWORKS,
  parseEphemeralStepSpec,
  recordLocalStepRework,
  resolveEphemeralPlanInput,
  type OrderWithDelegationBrief,
  type RecordedDelegationBrief,
  type StepReworkEscalationHint,
  type StepWithDelegationBrief,
} from "./host/port-delegation.ts";
import { buildRunStepChange } from "./host/port-run-step.ts";
import {
  accountChildModelSpend,
  address,
  applyDecision,
  checkPreview,
  decisionFields,
  fields,
  outgoing,
  permissionCeiling,
  policyRevisionTargets,
  proposalReason,
  rehearse,
  settleChild,
  subtreeOrderCount,
  unifiedFor,
  withUnifiedAvailable,
  type DecisionSender,
} from "./host/port-decisions.ts";

export {
  accountChildModelSpend,
  applyDecision,
  checkPreview,
  DEFAULT_MAX_STEP_REWORKS,
  permissionCeiling,
  policyRevisionTargets,
  settleChild,
  type DecisionSender,
  type OrderWithDelegationBrief,
  type RecordedDelegationBrief,
  type StepReworkEscalationHint,
  type StepWithDelegationBrief,
};

export interface CommanderBoardPostInput {
  body: string;
  kind?: BoardMessageKind;
  mentions?: readonly string[];
  attachments?: readonly BoardAttachment[];
}

export interface CommanderBoardPostResult {
  message: BoardMessage;
  wokenOrderIds: string[];
  seq: number;
}

export type CommanderSpawnEphemeralInput = Omit<EphemeralWorkerSpawnSpec, "orderId" | "maxOrderWorkers">;

export interface CommanderSpawnEphemeralResult {
  worker: EphemeralWorkerRecord;
  memberRef: string;
}

export type ExtendedStepTarget = Omit<G.StepTarget, "mode" | "memberRef"> & {
  mode?: G.StepTarget["mode"];
  memberRef?: string;
  ephemeral?: EphemeralStepSpec;
};

/** CommanderPort with additive peer-board and ephemeral-worker capabilities. */
export type HostCommanderPort = Omit<G.CommanderPort, "runStep" | "postBoardMessage"> & {
  runStep(ctx: G.ToolCall, stepId: string, target: ExtendedStepTarget): Promise<G.Receipt>;
  postBoardMessage(ctx: G.ToolCall, input: CommanderBoardPostInput): Promise<CommanderBoardPostResult>;
  spawnEphemeralWorker(ctx: G.ToolCall, spec: CommanderSpawnEphemeralInput): Promise<CommanderSpawnEphemeralResult>;
};

export interface TeamContext {
  checkReferences?: (s: Projection, current: G.OrderWrite, refs: G.TaskReference[]) => void;
  domain: G.Domain;
  store: Store;
  members(actor: G.Endpoint): G.Member[];
  inspectWorker?(uid: string): Promise<NonNullable<G.Member["tuning"]>>;
  revision(): G.Revision;
  graph(): GraphTopologyDef;
  capabilities(orderId: string, query: string): G.Capability[];
  allPrefabIds(): readonly string[];
  prefabHashes(actor: G.Endpoint, extra: readonly string[]): Record<string, string>;
  validateBatch(ops: readonly GraphOp[]): void;
  invalidateStepOutput?(nodeUid: string, reason: string): Promise<void> | void;
  humanFinalReview(orderId: string): boolean;
  availableMicros?(orderId: string, orderAvailableMicros: number): number;
  modelAccount?(orderId: string): Partial<ModelAccountSummary> | undefined;
  runCostHistoryMicros?(nodeUid: string): readonly number[];
  policy?: (ctx: G.TurnContext, batch: G.ScopeBatch) => ScopePolicyView | undefined;
  derive: G.ScopeKernel["derive"];
  authorize: G.ScopeKernel["authorize"];
  now(): number;
  /** Optional ephemeral worker pool hooks wired by GovernanceHost. */
  ephemeralWorkers?(orderId: string): EphemeralWorkerRecord[];
  spawnEphemeralWorker?(orderId: string, spec: CommanderSpawnEphemeralInput): EphemeralWorkerRecord;
  /** Optional peer board post hook wired by GovernanceHost (no sibling scope mutation). */
  postBoardMessage?(input: {
    orderId: string;
    from: BoardSender;
    body: string;
    kind?: BoardMessageKind;
    mentions?: readonly string[];
    attachments?: readonly BoardAttachment[];
    idempotencyKey?: string;
  }): CommanderBoardPostResult;
  /** Optional simple per-order `maxCostMicros` circuit breaker check. */
  checkCostCircuitBreaker?(orderId: string): void;
  /** Optional label lookup for deriving trusted BoardSender for a commander. */
  actorLabel?(actor: G.Endpoint): string;
  /** Optional Scenario 3 diffusion policy & load-balancer health hooks. */
  diffusionPolicy?(actor: G.Endpoint): CommanderDiffusionPolicy | undefined;
  providerHealth?(providerId: string | undefined): WorkerProviderHealth;
  workerErrorRate?(nodeUid: string): number;
  roundRobinCursors?: Map<string, number>;
}

function trustedBoardSenderFor(env: TeamContext, actor: G.Endpoint): BoardSender {
  if (actor.kind === "assistant") {
    return { kind: "coordinator", id: actor.threadId, label: env.actorLabel?.(actor) ?? "助手" };
  }
  const label = env.actorLabel?.(actor) ?? env.graph()?.nodes?.[actor.nodeUid]?.overrides?.label?.trim() ?? actor.nodeUid;
  return { kind: "commander", id: actor.nodeUid, label };
}

// Each write is one domain decision. The host supplies identity, lease and request key.
export function fixedTeamPort(env: TeamContext, claim: G.TurnContext, inbox: readonly string[]): HostCommanderPort {
  const bound = structuredClone(claim);
  function verify(ctx: G.TurnContext) {
    const { actor, orderId, attempt, lease, revision } = ctx;
    if (!canonicalDeepEqual(bound, { actor, orderId, attempt, lease, revision })) {
      throw new Error("工具调用与当前回合不符");
    }
  }
  function change(ctx: G.ToolCall, args: unknown[], build: (s: Projection, current: G.OrderWrite, c: G.Change) => void) {
    verify(ctx);
    const actor: G.CommitActor = { kind: "turn", ctx };
    const s = env.store.snapshot();
    const current = s.orders.get(ctx.orderId);
    if (!current || !canonicalDeepEqual(current.order.assignee, ctx.actor)) throw new Error("任务与当前指挥官不匹配");
    const c = batch(env.domain, ctx.actionId, sha256Hex(canonicalJson([ctx.orderId, ctx.attempt, args])), edit(current));
    if (env.store.lookup(actor, ctx.actionId)) return env.store.commit(actor, c);
    if (current.order.status !== "running" || current.order.hold) throw new Error("请先恢复任务再操作");
    if (["order", "run", "organize", "issue"].includes(String(args[0])) && ancestorExpired(s, ctx.orderId, env.now())) {
      throw new Error("任务已到硬截止时间，不能继续新增派发或执行");
    }
    build(s, current, c);
    c.consumedIds = [...inbox];
    if (c.effects.length || c.rulings.length || c.requests.length || c.resolutions.length ||
        c.previews.length || c.writes.length > 1 ||
        c.reports.some((r) => r.final || effectiveReportKind(r) !== "progress") ||
        args[0] === "step" ||
        (args[0] === "plan" && (
          (!current.steps.length && c.writes[0].steps.length) ||
          (!current.goals.length && c.writes[0].goals.length)
        ))) {
      c.writes[0].idleTurns = 0;
    }
    return env.store.commit(actor, c);
  }

  return {
    async inspectScope(ctx, workerRef) {
      verify(ctx);
      const members = env.members(ctx.actor);
      if (workerRef === undefined) return members;
      const worker = members.find((m) => m.memberRef === workerRef && m.active && !m.commanderId && !m.key.chamberPath.length);
      if (!worker || !env.inspectWorker) throw new Error("请使用当前辖区内直属工作节点的 memberRef 查询参数");
      return [{ ...worker, tuning: await env.inspectWorker(worker.key.nodeUid) }];
    },
    async listCapabilities(ctx, query) {
      verify(ctx);
      if (typeof query !== "string") throw new Error("能力查询关键字无效");
      return env.capabilities(ctx.orderId, query);
    },
    async postBoardMessage(ctx, input) {
      verify(ctx);
      if (!env.postBoardMessage) throw new Error("当前宿主未启用共享任务看板");
      const s = env.store.snapshot();
      const current = s.orders.get(ctx.orderId);
      if (!current || !canonicalDeepEqual(current.order.assignee, ctx.actor)) {
        throw new Error("任务与当前指挥官不匹配");
      }
      if (!["issued", "running"].includes(current.order.status) || current.order.hold === "paused") {
        throw new Error("当前任务已结束或暂停，不能在共享看板发言");
      }
      if (!isRecord(input)) throw new Error("看板消息参数必须是对象");
      const extra = unexpectedKey(input, ["body", "kind", "mentions", "attachments"]);
      if (extra !== undefined) throw new Error(`看板消息包含未支持字段：${extra}`);
      return env.postBoardMessage({
        orderId: ctx.orderId,
        from: trustedBoardSenderFor(env, ctx.actor),
        body: String(input.body ?? ""),
        ...(input.kind !== undefined ? { kind: input.kind as BoardMessageKind } : {}),
        ...(input.mentions !== undefined ? { mentions: input.mentions as readonly string[] } : {}),
        ...(input.attachments !== undefined ? { attachments: input.attachments as readonly BoardAttachment[] } : {}),
        idempotencyKey: ctx.actionId,
      });
    },
    async spawnEphemeralWorker(ctx, spec) {
      verify(ctx);
      if (!env.spawnEphemeralWorker) throw new Error("当前宿主未启用临时工人池");
      const s = env.store.snapshot();
      const current = s.orders.get(ctx.orderId);
      if (!current || !canonicalDeepEqual(current.order.assignee, ctx.actor)) {
        throw new Error("任务与当前指挥官不匹配");
      }
      if (current.order.status !== "running" || current.order.hold) {
        throw new Error("请先恢复任务再派生临时工人");
      }
      if (ancestorExpired(s, ctx.orderId, env.now())) {
        throw new Error("任务已到硬截止时间，不能继续派生临时工人");
      }
      env.checkCostCircuitBreaker?.(ctx.orderId);
      const parsed = parseEphemeralStepSpec({
        prefabId: spec.prefabId,
        label: spec.label,
        ...(spec.model !== undefined ? { model: spec.model } : {}),
        ...(spec.provider !== undefined ? { provider: spec.provider } : {}),
        ...(spec.ownedPaths !== undefined ? { ownedPaths: spec.ownedPaths } : {}),
        ...(spec.workerId !== undefined ? { workerId: spec.workerId } : {}),
      });
      assertAllowedEphemeralPrefab(env, ctx.orderId, parsed.prefabId);
      const worker = env.spawnEphemeralWorker(ctx.orderId, {
        ...spec,
        prefabId: parsed.prefabId,
        label: parsed.label,
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.provider !== undefined ? { provider: parsed.provider } : {}),
        ...(parsed.ownedPaths !== undefined ? { ownedPaths: parsed.ownedPaths } : {}),
        ...(parsed.workerId !== undefined ? { workerId: parsed.workerId } : {}),
      });
      return { worker, memberRef: `ephemeral:${worker.workerId}` };
    },
    async updatePlan(ctx, input) {
      return change(ctx, ["plan", input], (_s, current, c) => {
        const write = c.writes[0];
        let plan: unknown = input;
        if (Object.hasOwn(input, "handoff")) {
          const { handoff, ...rest } = input;
          const note = parseHandoff(handoff);
          const old = current.handoff;
          write.handoff = {
            revision: write.order.revision,
            attempt: write.order.attempt,
            note: { ...(old?.attempt === write.order.attempt ? old.note : {}), ...note },
          };
          if (Reflect.ownKeys(rest).length === 0) return;
          plan = rest;
        }
        const refs = new Map(env.members(ctx.actor).map((m) => [m.memberRef, address(m)]));
        const resolvedPlan = resolveEphemeralPlanInput(env, current, plan, refs);
        const result = check(resolvedPlan, current, refs);
        if (!result.ok) throw new Error("请检查计划中的字段、权限或依赖：" + result.path.join(" → "));
        if (result.state.steps.length > current.order.limits.maxNodes) {
          throw new Error(`计划步骤数 ${result.state.steps.length} 超过任务上限 ${current.order.limits.maxNodes}`);
        }
        c.writes[0].goals = [...result.state.goals];
        const prevStepMeta = new Map(current.steps.map((st) => [st.id, st as StepWithDelegationBrief]));
        c.writes[0].steps = result.state.steps.map((st) => {
          const prev = prevStepMeta.get(st.id);
          if (!prev) return st;
          const nextStep = st as StepWithDelegationBrief;
          if (typeof prev.reworkCount === "number" && prev.reworkCount > 0) nextStep.reworkCount = prev.reworkCount;
          if (prev.reworkEscalationHint !== undefined) nextStep.reworkEscalationHint = structuredClone(prev.reworkEscalationHint);
          return nextStep;
        });
      });
    },
    async organizeScope(ctx, intents) {
      return change(ctx, ["organize", intents], (s, current, c) => {
        const clean = parseIntents(intents);
        const allowed = new Set(env.capabilities(current.order.id, "").map((capability) => capability.prefabId));
        for (const [index, intent] of clean.entries()) {
          if (intent.kind === "create" && !allowed.has(intent.prefabId)) {
            throw new Error(
              `intents[${index}].prefabId「${intent.prefabId}」未获准用于本任务；` +
              "请先用能力查询（listCapabilities / governance_view capabilitiesQuery）确认可用预制件，或先申请权限",
            );
          }
        }
        const scopeBatch = rehearse(env, ctx, current.order, clean);
        if (current.order.mode === "proposal") {
          const previewRef = previewRefFor(scopeBatch);
          const parentRef = current.order.parent;
          const parent = parentRef ? s.orders.get(parentRef.orderId) : undefined;
          if (parentRef && !parent) throw new Error("找不到上级任务，无法提交图申请");
          const prior = s.requests.get(requestIdFor(ctx.actionId));
          const record = createRequest(
            current,
            ctx.actor,
            { kind: "graph", reason: proposalReason(clean), previewRef, expected: scopeBatch.expected },
            ctx.actionId,
            { ...(parent ? { parent } : {}), ...(!parent ? { recipient: "user" as const } : {}), ...(prior ? { prior } : {}) },
          );
          c.previews.push({ previewRef, batch: scopeBatch });
          c.requests.push(record);
          if (record.recipient !== "user") outgoing(c, current.order, record.recipient, record);
          c.receipt.outcome = "pending";
          c.receipt.ref = record.id;
          return;
        }
        c.effects.push({ kind: "graph", effectId: scopeBatch.actionId, orderId: ctx.orderId, attempt: ctx.attempt, batch: scopeBatch });
        c.receipt.outcome = "pending";
        c.receipt.ref = scopeBatch.actionId;
      });
    },
    async issueOrder(ctx, stepId, objective, criteria, limits?: Partial<G.Limits>, references?: G.TaskReference[]) {
      const lims = normalizeLimits(limits);
      const spec = limits ?? {};
      for (const criterion of criteria) fields(criterion, ["id", "text"]);
      return change(ctx, ["issue", stepId, objective, criteria, lims, ...(references === undefined ? [] : [references])], (s, current, c) => {
        env.checkCostCircuitBreaker?.(ctx.orderId);
        const budgeted = isBudgetedOrder(current.order) && s.ledger.accounts.has(ctx.orderId);
        if (budgeted && lims.costMicros <= 0) {
          throw new Error("已在预算账户内的任务派发子任务必须预留正数预算");
        }
        if (subtreeOrderCount(s, ctx.orderId) + 1 > current.order.limits.maxNodes) {
          throw new Error(`委派后将超过任务节点上限 ${current.order.limits.maxNodes}`);
        }
        if (budgeted) {
          const unified = unifiedFor(env, s, ctx.orderId);
          if (unified.available <= 0) {
            throw new Error(
              `当前任务统一可用额 ${unified.available} 微美元（债务 ${unified.debtMicros}），禁止新预留；` +
              "请先申请预算或缩小任务范围",
            );
          }
          const plan = planDelegationReservation(unified.available, lims.costMicros);
          if (!plan.ok) throw new Error(`委派预算不足：${plan.reason}；请先追加预算或缩小委派`);
        }
        const parentLimits = current.order.limits;
        const childLimits: G.Limits = {
          costMicros: budgeted ? lims.costMicros : 0,
          maxNodes: Object.hasOwn(spec, "maxNodes") ? lims.maxNodes : Math.min(parentLimits.maxNodes, lims.maxNodes),
          maxDepth: Object.hasOwn(spec, "maxDepth") ? lims.maxDepth : Math.max(1, parentLimits.maxDepth - 1),
          parallelism: Object.hasOwn(spec, "parallelism") ? lims.parallelism : Math.min(parentLimits.parallelism, lims.parallelism),
          maxAttempts: Object.hasOwn(spec, "maxAttempts") ? lims.maxAttempts : Math.min(parentLimits.maxAttempts, lims.maxAttempts),
          maxIdleTurns: Object.hasOwn(spec, "maxIdleTurns") ? lims.maxIdleTurns : Math.min(parentLimits.maxIdleTurns, lims.maxIdleTurns),
        };
        const id = sha256Hex(canonicalJson([ctx.orderId, ctx.actionId, stepId]));
        const { parent, child } = delegate(current, stepId, id, objective, criteria, childLimits);
        if (!env.members(ctx.actor).some((m) => canonicalDeepEqual(address(m), child.order.assignee))) {
          throw new Error("请选择直属指挥官");
        }
        const refs = selectReferences(s, current, stepId, references);
        if (refs.length) {
          env.checkReferences?.(s, current, refs);
          child.order.references = refs;
        }
        const parentStep = parent.steps.find((x) => x.id === stepId)!;
        const delegationBrief = buildCommanderDelegation(
          env, s, current, parentStep, child.order, childLimits, objective, criteria, refs,
        );
        (child.order as OrderWithDelegationBrief).delegationBrief = delegationBrief;
        (parentStep as StepWithDelegationBrief).delegationBrief = delegationBrief;
        c.writes = [parent, child];
        if (budgeted) {
          c.ledger.push({
            entryId: id, kind: "reserve", accountId: ctx.orderId, reservationId: id,
            forOrderId: id, stepId, micros: lims.costMicros,
          });
        }
        outgoing(c, child.order, child.order.assignee, child.order);
        c.receipt.ref = id;
      });
    },
    async runStep(ctx, stepId, target: ExtendedStepTarget) {
      if (!isRecord(target)) throw new Error("参数字段不匹配，请按工具定义重新提交");
      const rawMemberRef = typeof target.memberRef === "string" ? target.memberRef.trim() : undefined;
      const snapForKind = env.store.snapshot();
      const stepForKind = snapForKind.orders.get(ctx.orderId)?.steps.find((st) => st.id === stepId);
      const isPoolCall =
        (rawMemberRef !== undefined && rawMemberRef.startsWith("pool:")) ||
        (stepForKind !== undefined && isPoolStepAssignee(stepForKind.assignee));
      const isEphemeralCall =
        !isPoolCall &&
        (target.ephemeral !== undefined || (rawMemberRef !== undefined && rawMemberRef.startsWith("ephemeral:")));
      if (!isEphemeralCall && !isPoolCall) {
        fields(target, [
          "mode", "memberRef",
          ...(target.temporary === undefined ? [] : ["temporary"]),
          ...(target.references === undefined ? [] : ["references"]),
          ...(target.guidance === undefined ? [] : ["guidance"]),
        ]);
      } else {
        const extra = unexpectedKey(target, ["mode", "memberRef", "ephemeral", "temporary", "references", "guidance"]);
        if (extra !== undefined) throw new Error("参数字段不匹配，请按工具定义重新提交");
      }
      const temporary = target.temporary === undefined ? undefined : parseWorkerTuning(target.temporary);
      const guidance = target.guidance === undefined ? undefined : String(target.guidance).trim();
      if (target.guidance !== undefined && (typeof target.guidance !== "string" || !guidance)) {
        throw new Error("target.guidance 必须是非空文本");
      }
      return change(ctx, ["run", stepId, target], (s, current, c) => {
        buildRunStepChange({
          env, s, current, c, ctx, stepId, target, rawMemberRef, isEphemeralCall, isPoolCall, temporary, guidance,
        });
      });
    },
    async reviewStep(ctx, stepId, runId, decision) {
      decisionFields(decision);
      let reworkNodeUid: string | undefined;
      const reworkReason = decision.kind === "rework" ? decision.reason : "";
      const receipt = change(ctx, ["step", stepId, runId, decision], (s, _, c) => {
        const step = c.writes[0].steps.find((x) => x.id === stepId);
        if (!step) throw new Error("工作成果已变化，请重新核对运行");
        if (step.status === "blocked") {
          const result = step.execution?.kind === "run" ? s.results.get(step.execution.actionId) : undefined;
          if (step.execution?.kind !== "run" || step.execution.runId !== runId ||
              (result?.state !== "failed" && result?.state !== "unknown")) {
            throw new Error("只有失败或待核对的工作可以重做，请核对原运行诊断");
          }
          if (decision.kind !== "rework" || !decision.reason.trim()) {
            throw new Error("受阻工作只能填写原因后重做");
          }
          recordLocalStepRework(step, c.writes[0].order, stepId, runId, decision.reason);
          const staleActionId = step.execution.actionId;
          const staleHold = s.ledger.reservations.get(staleActionId);
          if (staleHold?.remaining && staleHold.accountId === ctx.orderId && s.ledger.accounts.has(ctx.orderId)) {
            c.ledger.push({
              kind: "release", accountId: ctx.orderId, reservationId: staleActionId,
              micros: staleHold.remaining, sourceActionId: ctx.actionId,
              entryId: "rework/" + ctx.actionId + "/" + staleActionId,
            });
          }
          if ("nodeUid" in step.assignee) reworkNodeUid = step.assignee.nodeUid;
          step.status = "pending";
          delete step.execution;
          if (c.writes[0].order.hold === "waiting") {
            delete c.writes[0].order.hold;
            delete c.writes[0].wait;
          }
          refreshSteps(c.writes[0]);
          return;
        }
        if (step.status !== "review" || step.execution?.kind !== "run" || step.execution.runId !== runId ||
            s.results.get(step.execution.actionId)?.state !== "committed") {
          throw new Error("工作成果已变化，请重新核对运行");
        }
        if (decision.kind === "accept") {
          step.status = "accepted";
          delete (step as StepWithDelegationBrief).reworkEscalationHint;
        } else if (decision.kind === "rework" && decision.reason.trim()) {
          recordLocalStepRework(step, c.writes[0].order, stepId, runId, decision.reason);
          if ("nodeUid" in step.assignee) reworkNodeUid = step.assignee.nodeUid;
          step.status = "pending";
          delete step.execution;
        } else {
          throw new Error("固定工作节点仅支持通过或填写原因后重做");
        }
        refreshSteps(c.writes[0]);
      });
      if (reworkNodeUid !== undefined) {
        await env.invalidateStepOutput?.(reworkNodeUid, reworkReason);
      }
      return receipt;
    },
    async report(ctx, input) {
      if (!isRecord(input) || unexpectedKey(input, [
        "final", "kind", "summary", "proofs", "threadId", "inReplyTo", "stepId", "references", "escalatedFrom",
      ]) !== undefined) {
        throw new Error("参数字段不匹配，请按工具定义重新提交");
      }
      if (typeof input.summary !== "string" || !input.summary.trim()) {
        throw new Error("请提供非空的汇报或交流摘要");
      }
      let kind: G.ReportKind;
      let isFinal: boolean;
      if (input.kind !== undefined) {
        if (typeof input.kind !== "string" || !REPORT_KINDS.includes(input.kind as G.ReportKind)) {
          throw new Error(`交流类型 kind 只能是 ${REPORT_KINDS.join(" / ")}`);
        }
        kind = input.kind as G.ReportKind;
        isFinal = kind === "final";
        if (input.final !== undefined && input.final !== isFinal) {
          throw new Error(`交流类型 ${kind} 与 final=${String(input.final)} 冲突`);
        }
      } else {
        if (typeof input.final !== "boolean") throw new Error("请提供报告类型（kind 或 final）、摘要");
        isFinal = input.final;
        kind = isFinal ? "final" : "progress";
      }
      const rawProofs = input.proofs ?? [];
      if (!Array.isArray(rawProofs)) throw new Error("proofs 必须是数组");
      for (const proof of rawProofs) fields(proof, ["criterionId", "ref"]);
      const threadId = input.threadId === undefined ? undefined : String(input.threadId).trim();
      if (input.threadId !== undefined && (typeof input.threadId !== "string" || !threadId)) throw new Error("threadId 必须是非空字符串");
      const inReplyTo = input.inReplyTo === undefined ? undefined : String(input.inReplyTo).trim();
      if (input.inReplyTo !== undefined && (typeof input.inReplyTo !== "string" || !inReplyTo)) throw new Error("inReplyTo 必须是非空字符串");
      const stepId = input.stepId === undefined ? undefined : String(input.stepId).trim();
      if (input.stepId !== undefined && (typeof input.stepId !== "string" || !stepId)) throw new Error("stepId 必须是非空字符串");
      const references = input.references === undefined ? undefined : parseTaskReferences(input.references);
      const link = input.escalatedFrom === undefined ? undefined : parseEscalationLink(input.escalatedFrom);
      return change(ctx, ["report", input], (s, current, c) => {
        if (references?.length) env.checkReferences?.(s, current, references);
        const escalatedFrom = link && pinEscalation(s, ctx.orderId, link);
        const accepted = acceptedRefs(current, (orderId) => s.orders.get(orderId)?.order.activeReportId);
        const proofs = rawProofs.map(({ criterionId, ref }, index) => {
          for (const step of current.steps) {
            if (step.status !== "accepted") continue;
            if (step.execution?.kind === "run" && step.execution.runId === ref) {
              const r = s.results.get(step.execution.actionId);
              if (r?.state === "committed" && r.ref === ref) return { criterionId, ref, digest: r.digest, runId: ref };
            }
            if (step.execution?.kind === "child") {
              const id = step.execution.orderId;
              const report = s.reports.get(ref);
              if (report && report.orderId === id && s.orders.get(id)?.order.activeReportId === ref) {
                return { criterionId, ref, digest: sha256Hex(canonicalJson(report)) };
              }
            }
          }
          throw new Error(
            `proofs[${index}].ref 收到的值「${ref}」不可引用：proof.ref 必须是本任务已验收运行的 runId ` +
            "或已验收子报告的 report id；订单号、未验收/失败/中断的 run、以及文件或知识库路径均不接受。" +
            `当前可引用：已验收运行 ${accepted.runs.length ? accepted.runs.join("、") : "（无）"}；` +
            `已验收子报告 ${accepted.childReports.length ? accepted.childReports.join("、") : "（无）"}。` +
            "请从 inspectScope.acceptedWork / governance_view.acceptedWorkByOrder（或运行完成消息）复制合法值后重新提交。",
          );
        });
        const report: G.Report = {
          id: ctx.actionId,
          orderId: ctx.orderId,
          attempt: ctx.attempt,
          seq: 1 + [...s.reports.values()].filter((r) => r.orderId === ctx.orderId).length,
          basedOnRevision: ctx.revision,
          final: isFinal,
          kind,
          threadId: threadId ?? ctx.actionId,
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(stepId ? { stepId } : {}),
          ...(references?.length ? { references } : {}),
          ...(escalatedFrom ? { escalatedFrom } : {}),
          summary: input.summary.trim(),
          proofs,
        };
        const priorReports = [...s.reports.values()].filter((r) => r.orderId === ctx.orderId);
        const acceptedChildReports = current.steps.flatMap((step) =>
          step.status === "accepted" && step.execution?.kind === "child"
            ? [s.orders.get(step.execution.orderId)?.order.activeReportId]
            : []).filter((id): id is string => Boolean(id));
        c.writes = [submitReport(current, report, { priorReports, acceptedChildReports })];
        c.reports.push(report);
        if (kind !== "progress") outgoing(c, current.order, current.order.issuer, report);
        c.receipt.ref = report.id;
      });
    },
    async review(ctx, target, decision) {
      fields(target, ["orderId", "attempt", "reportId", "reportSeq", "expectedRevision"]);
      decisionFields(decision);
      return change(ctx, ["review", target, decision], (s, parent, c) => {
        const child = s.orders.get(target.orderId);
        const report = s.reports.get(target.reportId);
        if (!child || !report) throw new Error("找不到要验收的子任务或报告");
        if (decision.references?.length) env.checkReferences?.(s, parent, decision.references);
        if (decision.kind === "accept" && ctx.actor.kind === "assistant" &&
            !child.order.parent && env.humanFinalReview(target.orderId)) {
          throw new Error("该任务要求人工终审，根报告必须由用户签收");
        }
        const ruling = { target, decision };
        const next = reviewReport(child, report, ruling, parent);
        c.writes = [next.parent!, next.child];
        c.rulings.push(ruling);
        if (report.final && decision.kind === "accept") {
          if (isBudgetedOrder(child.order) && s.ledger.accounts.has(target.orderId)) {
            const model = env.modelAccount?.(target.orderId);
            accountChildModelSpend(s, c, target.orderId, model?.directSpent ?? 0);
            settleChild(s, c, target.orderId, model);
          }
        } else {
          outgoing(c, next.child.order, next.child.order.assignee, ruling);
        }
        if (decision.kind === "hold_escalated" && decision.escalate) {
          const esc = decision.escalate;
          const escRefs = esc.references?.length ? parseTaskReferences(esc.references) : undefined;
          if (escRefs?.length) env.checkReferences?.(s, parent, escRefs);
          const link: G.EscalationLink = {
            orderId: child.order.id,
            threadId: report.threadId ?? report.id,
            reportId: report.id,
          };
          const isRootSelf = !parent.order.parent && canonicalDeepEqual(parent.order.assignee, parent.order.issuer);
          if (isRootSelf) {
            const reqActionId = ctx.actionId + "/escalate";
            const prior = s.requests.get(requestIdFor(reqActionId));
            const reqRecord = createRequest(parent, ctx.actor, {
              kind: "support", reason: decision.reason, question: esc.summary.trim(),
              escalatedFrom: link, ...(escRefs?.length ? { references: escRefs } : {}),
            }, reqActionId, { recipient: "user", ...(prior ? { prior } : {}) });
            c.requests.push(reqRecord);
          } else {
            const escReportId = ctx.actionId + "/escalate";
            const escReport: G.Report = {
              id: escReportId, orderId: parent.order.id, attempt: parent.order.attempt,
              seq: 1 + [...s.reports.values()].filter((r) => r.orderId === parent.order.id).length,
              basedOnRevision: parent.order.revision, final: false, kind: esc.kind ?? "help",
              threadId: escReportId, escalatedFrom: link,
              ...(escRefs?.length ? { references: escRefs } : {}),
              summary: esc.summary.trim(), proofs: [],
            };
            c.reports.push(escReport);
            outgoing(c, next.parent!.order, next.parent!.order.issuer, escReport, "/escalate-message");
          }
        }
      });
    },
    async requestSupport(ctx, request) {
      return change(ctx, ["request", request], (s, current, c) => {
        const input = parseRequestInput(request);
        if (input.kind === "budget" && !isBudgetedOrder(current.order)) {
          throw new Error("当前任务没有预算账户，无需提交预算申请；请直接推进工作");
        }
        if (input.kind === "support" && input.references?.length) env.checkReferences?.(s, current, input.references);
        if (input.kind === "support" && input.escalatedFrom) {
          input.escalatedFrom = pinEscalation(s, ctx.orderId, input.escalatedFrom);
        }
        const parentRef = current.order.parent;
        const parent = parentRef ? s.orders.get(parentRef.orderId) : undefined;
        if (parentRef && !parent) throw new Error("找不到上级任务，无法提交申请");
        const isRootSelf = !parentRef && canonicalDeepEqual(current.order.assignee, current.order.issuer);
        const ceiling = parent
          ? env.capabilities(parent.order.id, "").map((cap) => cap.prefabId)
          : current.order.issuer.kind === "assistant" ? env.allPrefabIds() : undefined;
        const balance = parent ? s.ledger.accounts.get(parent.order.id) : undefined;
        const parentUnified = parent ? unifiedFor(env, s, parent.order.id) : undefined;
        if (parent && input.kind === "budget") {
          if (!balance || !parentUnified) throw new Error("缺少直属上级余额，无法校验预算申请");
          if (parentUnified.available <= 0) {
            throw new Error(
              `直属上级统一可用额 ${parentUnified.available} 微美元（债务 ${parentUnified.debtMicros}），` +
              "不能再承诺预算增额；请先完成上级预算追加",
            );
          }
          const plan = planDelegationReservation(parentUnified.available, input.additionalMicros);
          if (!plan.ok) throw new Error(`预算申请超过上级可预留额度：${plan.reason}`);
        }
        const parentBalance = balance && parentUnified ? withUnifiedAvailable(balance, parentUnified) : undefined;
        const prior = s.requests.get(requestIdFor(ctx.actionId));
        const record = createRequest(current, ctx.actor, input, ctx.actionId, {
          ...(parent ? { parent } : {}),
          ...(parentBalance ? { parentBalance } : {}),
          ...(isRootSelf && input.kind === "support" ? { recipient: "user" as const } : {}),
          ...(ceiling ? { allowedPrefabIds: ceiling } : {}),
          ...(prior ? { prior } : {}),
        });
        c.requests.push(record);
        if (record.recipient !== "user") outgoing(c, current.order, record.recipient, record);
        c.receipt.ref = record.id;
      });
    },
    async resolveRequest(ctx, resolution) {
      return change(ctx, ["resolve", resolution], (s, current, c) => {
        if (!isRecord(resolution)) throw new Error("决定内容不完整");
        if (resolution.references?.length) env.checkReferences?.(s, current, resolution.references);
        const old = s.requests.get(String(resolution.requestId));
        if (!old) throw new Error("找不到要决定的申请");
        if (old.state !== "pending") throw new Error("申请已决定或失效，不能重复决定");
        const requester = s.orders.get(old.orderId);
        if (!requester) throw new Error("申请对应的任务不存在");
        if (requester.order.parent?.orderId !== ctx.orderId) throw new Error("请在直属下级所在的任务回合处理该申请");
        const step = current.steps.find((x) => x.execution?.kind === "child" && x.execution.orderId === old.orderId);
        if (!step) throw new Error("申请对应的委派步骤不存在，请核对计划");
        const options: NonNullable<Parameters<typeof resolveRequest>[3]> = { orderAttempt: requester.order.attempt };
        if (old.input.kind === "budget") {
          const balance = s.ledger.accounts.get(ctx.orderId);
          if (!balance) throw new Error("缺少直属上级余额，无法决定预算申请");
          if (resolution.outcome === "approve") {
            const unified = unifiedFor(env, s, ctx.orderId);
            if (unified.available <= 0) {
              throw new Error(
                `当前任务统一可用额 ${unified.available} 微美元（债务 ${unified.debtMicros}），` +
                "不能再批准预算追加；请先向上级申请预算",
              );
            }
            const plan = planDelegationReservation(unified.available, old.input.additionalMicros);
            if (!plan.ok) throw new Error(`预算追加超过可预留额度：${plan.reason}`);
            options.parentBalance = withUnifiedAvailable(balance, unified);
          } else {
            options.parentBalance = balance;
          }
        }
        if (old.input.kind === "permission") {
          options.grantablePrefabIds = env.capabilities(ctx.orderId, "").map((cap) => cap.prefabId);
        }
        let preview: G.ScopePreview | undefined;
        if (old.input.kind === "graph" && isRecord(resolution) && resolution.outcome === "approve") {
          preview = checkPreview(env, s, old);
          options.preview = { previewRef: old.input.previewRef, expected: old.input.expected };
        }
        const decision = resolveRequest(old, ctx.actor, resolution, options);
        applyDecision(env.domain, s, c, current, old, decision, preview, { kind: "endpoint", endpoint: ctx.actor });
        c.receipt.ref = old.id;
      });
    },
    async wait(ctx, stepIds, untilMs) {
      return change(ctx, ["wait", stepIds, untilMs], (_, current, c) => {
        const pending = current.steps.filter((step) => step.status === "running");
        if (!stepIds.length || !Number.isSafeInteger(untilMs) || untilMs <= env.now() ||
            (current.order.deadlineMs !== undefined && untilMs > current.order.deadlineMs) ||
            current.steps.some((x) => x.status === "ready" || x.status === "review") ||
            stepIds.some((id) => !pending.some((x) => x.id === id))) {
          throw new Error("等待条件无效或仍有可推进的步骤");
        }
        c.writes[0].order.hold = "waiting";
        c.writes[0].wait = { stepIds, untilMs };
      });
    },
  };
}
