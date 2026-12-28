/**
 * Shared decision, preview verification, policy propagation, and child settlement helpers
 * extracted from `commander-port.ts` to keep every module cohesive and <= 800 lines.
 */
import {
  canonicalDeepEqual,
  canonicalJson,
  NON_FINAL_DECISION_KINDS,
  parseTaskReferences,
  type Governance as G,
} from "@calcite/contract";
import { authorizedOpsDigest } from "../effects.ts";
import { edit } from "../order.ts";
import { graphActionId, previewRefFor } from "../preview.ts";
import { unifiedAccount, type ModelAccountSummary } from "../accounting.ts";
import type { RequestDecision } from "../requests.ts";
import { effectivePolicy, subtreeOrders, type Projection } from "../store.ts";
import { isRecord, unexpectedKey } from "../validate-input.ts";
import type { TeamContext } from "../commander-port.ts";

export function fields(value: unknown, keys: readonly string[]) {
  if (!isRecord(value) || unexpectedKey(value, keys) !== undefined ||
      keys.some((k) => !Object.hasOwn(value, k))) {
    throw new Error("参数字段不匹配，请按工具定义重新提交");
  }
}

export function decisionFields(d: G.Decision) {
  if (!isRecord(d) || typeof d.kind !== "string") throw new Error("请说明验收决定");
  if (d.kind === "accept") {
    const allowed = ["kind", "reason", "references"];
    if (unexpectedKey(d, allowed) !== undefined) throw new Error("参数字段不匹配，请按工具定义重新提交");
    if (d.reason !== undefined && (typeof d.reason !== "string" || !d.reason.trim())) {
      throw new Error("请提供有效的验收说明");
    }
    if (d.references !== undefined) parseTaskReferences(d.references);
    return;
  }
  if (d.kind === "rework" || d.kind === "supplement") {
    const allowed = ["kind", "reason", "criterionIds", "references"];
    if (unexpectedKey(d, allowed) !== undefined ||
        !Object.hasOwn(d, "reason") || !Object.hasOwn(d, "criterionIds")) {
      throw new Error("参数字段不匹配，请按工具定义重新提交");
    }
    if (typeof d.reason !== "string" || !d.reason.trim() ||
        !Array.isArray(d.criterionIds) || !d.criterionIds.length) {
      throw new Error("请说明验收决定及相关标准");
    }
    if (d.references !== undefined) parseTaskReferences(d.references);
    return;
  }
  if (NON_FINAL_DECISION_KINDS.includes(d.kind as G.NonFinalDecisionKind)) {
    const nonFinal = d as Extract<G.Decision, { kind: G.NonFinalDecisionKind }>;
    const allowed = ["kind", "reason", "references", "nextGuidance", ...(nonFinal.kind === "hold_escalated" ? ["escalate"] : [])];
    if (unexpectedKey(nonFinal, allowed) !== undefined || !Object.hasOwn(nonFinal, "reason")) {
      throw new Error("参数字段不匹配，请按工具定义重新提交");
    }
    if (typeof nonFinal.reason !== "string" || !nonFinal.reason.trim()) {
      throw new Error("请填写具体的批阅意见或答复内容");
    }
    if (nonFinal.references !== undefined) parseTaskReferences(nonFinal.references);
    if (nonFinal.nextGuidance !== undefined && (typeof nonFinal.nextGuidance !== "string" || !nonFinal.nextGuidance.trim())) {
      throw new Error("nextGuidance 必须是非空文本");
    }
    if (nonFinal.escalate !== undefined) {
      if (!isRecord(nonFinal.escalate) || unexpectedKey(nonFinal.escalate, ["kind", "summary", "references"]) !== undefined) {
        throw new Error("escalate 参数字段不匹配");
      }
      if (nonFinal.escalate.kind !== undefined && nonFinal.escalate.kind !== "proposal" && nonFinal.escalate.kind !== "help") {
        throw new Error("escalate.kind 只支持 proposal 或 help");
      }
      if (typeof nonFinal.escalate.summary !== "string" || !nonFinal.escalate.summary.trim()) {
        throw new Error("向上升级时必须提供 escalate.summary");
      }
      if (nonFinal.escalate.references !== undefined) parseTaskReferences(nonFinal.escalate.references);
    }
    return;
  }
  throw new Error("不支持的批阅决定类型");
}

export function address(member: G.Member): G.Step["assignee"] {
  return { ...member.key, incarnation: member.incarnation, kind: member.commanderId ? "commander" : "worker" };
}

/** 上行消息：发给直属上级或助手根。 */
export function outgoing(c: G.Change, order: G.Order, to: G.Endpoint, payload: G.Mail["payload"], suffix = "/message") {
  const id = c.actionId + suffix;
  c.outgoing.push({
    id,
    from: canonicalDeepEqual(to, order.issuer) ? order.assignee : order.issuer,
    to,
    orderId: order.id,
    attempt: order.attempt,
    parentOrderId: order.parent?.orderId,
    planStepId: order.parent?.stepId,
    idempotencyKey: id,
    payload,
  });
}

export function proposalReason(intents: readonly G.Intent[]): string {
  const parts = intents.slice(0, 6).map((intent) => intent.kind === "create"
    ? `创建 ${intent.prefabId}（${intent.purpose}）`
    : intent.kind === "wire" ? `连线 ${intent.from} → ${intent.to}` : `配置 ${intent.ref}`);
  return "组织提案：" + parts.join("；") + (intents.length > parts.length ? ` 等 ${intents.length} 项` : "");
}

/** 已委派子任务数（含所有后代，不含自身）。 */
export function subtreeOrderCount(state: Projection, orderId: string): number {
  const ids = new Set([orderId]);
  let count = 0;
  for (let grew = true; grew;) {
    grew = false;
    for (const write of state.orders.values()) {
      if (write.order.parent && ids.has(write.order.parent.orderId) && !ids.has(write.order.id)) {
        ids.add(write.order.id);
        count += 1;
        grew = true;
      }
    }
  }
  return count;
}

/**
 * 锁外预演：以调用者身份展开受限意图，产出授权后的图操作及其摘要。
 * 发现禁用项整批抛错——不能把被拒绝的写入转成申请来洗掉限制。
 */
export function rehearse(env: TeamContext, ctx: G.ToolCall, order: G.Order, intents: G.Intent[]): G.ScopeBatch {
  const expected = env.revision();
  const creates = intents.flatMap((intent) => intent.kind === "create" ? [intent.prefabId] : []);
  const scopeBatch: G.ScopeBatch = {
    expected,
    actionId: graphActionId(ctx.actionId),
    policyRevision: order.policyRevision,
    prefabHashes: env.prefabHashes(ctx.actor, creates),
    intents,
  };
  let ops: ReturnType<G.ScopeKernel["authorize"]>;
  try {
    ops = env.authorize(ctx, env.derive(env.domain, env.graph(), expected), scopeBatch);
  } catch (err) {
    throw new Error("组织提交未获授权：" + (err instanceof Error ? err.message : String(err)));
  }
  if (!ops.length) throw new Error("组织批次没有产生任何图操作");
  env.validateBatch(ops);
  scopeBatch.opsDigest = authorizedOpsDigest(ops);
  return scopeBatch;
}

/**
 * 批准图申请前的实时复核：预演记录完整、图未前进、申请者任务版本未变，
 * 且按当前图重新展开的产物与预演摘要逐字节一致。任何一项不成立都要求重新预演。
 */
export function checkPreview(
  scope: Pick<TeamContext, "domain" | "revision" | "graph" | "derive" | "authorize">,
  state: Projection,
  record: G.RequestRecord,
): G.ScopePreview {
  const input = record.input;
  if (input.kind !== "graph") throw new Error("该申请不是图申请");
  const preview = state.previews.get(input.previewRef);
  if (!preview || previewRefFor(preview.batch) !== input.previewRef) {
    throw new Error("图申请引用的预演记录缺失或已被改写，请重新预演");
  }
  if (!canonicalDeepEqual(preview.batch.expected, input.expected) ||
      !canonicalDeepEqual(scope.revision(), input.expected)) {
    throw new Error("图预览已变化，请重新预演");
  }
  const requester = state.orders.get(record.orderId)?.order;
  if (!requester || requester.attempt !== record.attempt ||
      requester.policyRevision !== preview.batch.policyRevision) {
    throw new Error("图申请已随任务版本失效，请重新预演");
  }
  const ops = scope.authorize(
    { actor: requester.assignee, orderId: requester.id, attempt: requester.attempt, lease: 0, revision: requester.revision },
    scope.derive(scope.domain, scope.graph(), preview.batch.expected),
    preview.batch,
  );
  if (authorizedOpsDigest(ops) !== preview.batch.opsDigest) throw new Error("图预览内容已变化，请重新预演");
  return preview;
}

export type DecisionSender =
  | { kind: "endpoint"; endpoint: G.Endpoint }
  | { kind: "system"; actionId: string };

function isAncestor(state: Projection, candidate: string, orderId: string): boolean {
  const seen = new Set<string>();
  let cursor = state.orders.get(orderId)?.order.parent?.orderId;
  while (cursor !== undefined && !seen.has(cursor)) {
    if (cursor === candidate) return true;
    seen.add(cursor);
    cursor = state.orders.get(cursor)?.order.parent?.orderId;
  }
  return false;
}

/** 策略版本变更需要同步的订单：自身与“从该订单或更上层继承策略”的后代。 */
export function policyRevisionTargets(state: Projection, orderId: string): string[] {
  const out = [orderId];
  for (const write of subtreeOrders(state, orderId)) {
    let source: string | undefined = write.order.id;
    const seen = new Set<string>();
    while (source !== undefined && !seen.has(source) && !state.policies.has(source)) {
      seen.add(source);
      source = state.orders.get(source)?.order.parent?.orderId;
    }
    if (source === undefined || source === orderId || isAncestor(state, source, orderId)) {
      out.push(write.order.id);
    }
  }
  return out;
}

/** 用户/接管者代决定权限申请时的可授予上限。 */
export function permissionCeiling(
  state: Projection,
  requester: G.OrderWrite,
  rootCeiling: readonly string[],
): readonly string[] {
  const parentRef = requester.order.parent;
  if (!parentRef) return rootCeiling;
  const parent = state.orders.get(parentRef.orderId);
  return parent ? effectivePolicy(state, parent.order.id)?.allowedPrefabIds ?? [] : [];
}

/** 把一份申请决定落成 Change 的公共部分：预算出资、权限授予、图效果、回执与下发通知。 */
export function applyDecision(
  domain: G.Domain,
  state: Projection,
  change: G.Change,
  primary: G.OrderWrite,
  record: G.RequestRecord,
  decision: RequestDecision,
  preview: G.ScopePreview | undefined,
  sender: DecisionSender,
): void {
  const requester = state.orders.get(record.orderId);
  if (!requester) throw new Error("申请对应的任务不存在");
  const parentRef = requester.order.parent;
  const parent = parentRef ? state.orders.get(parentRef.orderId) : undefined;
  const step = parent?.steps.find((x) => x.execution?.kind === "child" && x.execution.orderId === record.orderId);
  if (parentRef && (!parent || !step)) throw new Error("申请对应的委派步骤不存在，请核对计划");
  for (const op of decision.ledger) {
    if (record.input.kind === "budget" && parent && step) {
      change.ledger.push({
        kind: "reserve",
        accountId: parent.order.id,
        reservationId: op.reservationId,
        forOrderId: record.orderId,
        stepId: step.id,
        micros: op.micros,
        entryId: op.entryId,
      });
    } else change.ledger.push(op);
  }
  change.requests.push(...decision.requests);
  change.resolutions.push(...decision.resolutions);
  if (decision.request.state === "approved") {
    if (record.input.kind === "graph" && preview) {
      change.effects.push({
        kind: "graph",
        effectId: preview.batch.actionId,
        orderId: record.orderId,
        attempt: record.attempt,
        batch: structuredClone(preview.batch),
      });
    } else if (record.input.kind === "permission") {
      const base = state.policies.get(requester.order.id) ?? effectivePolicy(state, requester.order.id);
      if (!base) throw new Error("缺少生效策略，无法授予权限");
      const revision = base.revision + 1;
      const affected = policyRevisionTargets(state, requester.order.id);
      for (const id of affected) {
        const current = state.orders.get(id);
        if (!current || ["accepted", "cancelled", "superseded"].includes(current.order.status)) continue;
        const next = id === primary.order.id ? primary : edit(current);
        next.order.policyRevision = revision;
        if (next !== primary && !change.writes.some((write) => write.order.id === next.order.id)) {
          change.writes.push(next);
        }
      }
      const ceiling = parent ? effectivePolicy(state, parent.order.id)?.allowedPrefabIds : undefined;
      if (parent && ceiling === undefined) throw new Error("缺少上级生效策略，无法授予权限");
      if (ceiling && record.input.requestedPrefabIds.some((id) => !ceiling.includes(id))) {
        throw new Error("申请的权限超出直属上级授权范围");
      }
      const allowed = [...new Set([...base.allowedPrefabIds, ...record.input.requestedPrefabIds])]
        .filter((id) => ceiling === undefined || ceiling.includes(id));
      if (!allowed.length) throw new Error("授予后没有可用的预制件权限");
      change.policies.push({
        orderId: requester.order.id,
        expectedRevision: state.policies.get(requester.order.id)?.revision ?? null,
        policy: { ...base, revision, allowedPrefabIds: allowed },
      });
      change.requests[change.requests.length - 1] = { ...decision.request, state: "applied" };
    } else {
      change.requests[change.requests.length - 1] = { ...decision.request, state: "applied" };
    }
  }
  const resolution = decision.resolutions[0];
  const needsRequesterWrite = Boolean(resolution?.references?.length || requester.order.hold === "waiting");
  if (needsRequesterWrite && !["accepted", "cancelled", "superseded"].includes(requester.order.status)) {
    const existingWrite = change.writes.find((w) => w.order.id === requester.order.id);
    const targetWrite = existingWrite ?? (requester.order.id === primary.order.id ? primary : edit(requester));
    if (resolution?.references?.length) {
      const merged = [...(targetWrite.order.references ?? [])];
      for (const item of resolution.references) {
        if (!merged.some((r) => r.source === item.source && r.ref === item.ref && r.revision === item.revision)) {
          merged.push(structuredClone(item));
        }
      }
      targetWrite.order.references = merged;
    }
    if (targetWrite.order.hold === "waiting") {
      delete targetWrite.order.hold;
      delete targetWrite.wait;
    }
    if (!existingWrite && targetWrite !== primary) {
      change.writes.push(targetWrite);
    }
  }
  if (record.requester !== "user") {
    const id = change.actionId + "/message";
    change.outgoing.push({
      id,
      from: sender.kind === "endpoint" ? sender.endpoint : { ...domain, kind: "system", actionId: sender.actionId },
      to: record.requester,
      orderId: record.orderId,
      attempt: requester.order.attempt,
      parentOrderId: requester.order.parent?.orderId,
      planStepId: requester.order.parent?.stepId,
      idempotencyKey: id,
      payload: decision.resolutions[0],
    });
  }
}

/** 把子单已消费的模型费用折入其订单账本（预留→结算），由 entryId 去重。 */
export function accountChildModelSpend(
  state: Projection,
  change: G.Change,
  childId: string,
  directSpentMicros: number,
): void {
  if (!Number.isSafeInteger(directSpentMicros) || directSpentMicros <= 0) return;
  const reservationId = `model-settle/${childId}`;
  if (state.ledger.entries.has(reservationId + "/settle")) return;
  change.ledger.push({
    kind: "reserve", accountId: childId, reservationId, forOrderId: childId,
    stepId: "model", micros: directSpentMicros, entryId: reservationId + "/reserve",
  });
  change.ledger.push({
    kind: "settle", accountId: childId, reservationId, sourceActionId: reservationId,
    micros: directSpentMicros, entryId: reservationId + "/settle",
  });
}

export function settleChild(
  state: Projection,
  c: G.Change,
  childId: string,
  model?: Partial<Pick<ModelAccountSummary, "directSpent" | "reserved" | "unknown">>,
) {
  const balance = state.ledger.accounts.get(childId);
  if (!balance || balance.reserved) throw new Error("子任务成本尚未完成核对");
  const modelReserved = model?.reserved ?? 0;
  const modelUnknown = model?.unknown ?? 0;
  if (modelReserved > 0 || modelUnknown > 0) {
    throw new Error(
      `子任务 ${childId} 仍有未结算的模型调用（预留 ${modelReserved} / 未核实 ${modelUnknown} 微美元），` +
      "请等待结算或先完成模型用量核对后再验收",
    );
  }
  const directSpent = model?.directSpent ?? 0;
  const modelAccounted = state.ledger.entries.has(`model-settle/${childId}/settle`);
  let spent = balance.spent + (modelAccounted ? 0 : directSpent) - (state.ledger.forwarded.get(childId) ?? 0);
  const holds = [...state.ledger.reservations.entries()].filter(([, hold]) =>
    hold.forOrderId === childId && hold.accountId !== childId && hold.remaining > 0);
  const reservedTotal = holds.reduce((sum, [, hold]) => sum + hold.remaining, 0);
  if (spent > reservedTotal) {
    throw new Error(
      `子任务 ${childId} 实际支出 ${spent} 微美元超过父任务剩余预留 ${reservedTotal} 微美元，` +
      `超出 ${spent - reservedTotal} 微美元，需上级追加预算后再验收`,
    );
  }
  for (const [reservationId, hold] of holds) {
    const paid = Math.min(spent, hold.remaining);
    for (const kind of ["settle", "release"] as const) {
      const micros = kind === "settle" ? paid : hold.remaining - paid;
      if (micros) {
        c.ledger.push({
          kind, micros, accountId: hold.accountId, reservationId,
          sourceActionId: c.actionId, entryId: canonicalJson([c.actionId, reservationId, kind]),
        });
      }
    }
    spent -= paid;
  }
  if (spent) throw new Error("未找到可结算的委派预留");
}

export function unifiedFor(env: TeamContext, state: Projection, orderId: string) {
  return unifiedAccount(state.ledger.accounts.get(orderId), env.modelAccount?.(orderId));
}

export function withUnifiedAvailable(balance: G.Balance, unified: ReturnType<typeof unifiedFor>): G.Balance {
  return { ...balance, available: unified.available };
}
