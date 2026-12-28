/**
 * `runStep` execution builder (persistent + pool load-balanced + ephemeral worker dispatch + legacy run budget)
 * extracted from `commander-port.ts` to keep every file cohesive and <= 800 lines.
 */
import { canonicalDeepEqual, type Governance as G } from "@calcite/contract";
import { ephemeralWorkerIdFor } from "../ephemeral-pool.ts";
import {
  isPoolStepAssignee,
  normalizePoolPrefabAlias,
  parsePoolRef,
  poolPrefabFromAssignee,
  selectWorkerForStep,
  type WorkerCandidate,
} from "../load-balancer.ts";
import { actionRunId } from "../managed-run.ts";
import { isBudgetedOrder } from "../order.ts";
import { planRunStepReservation, resolveManagedRunBudget } from "../run-budget.ts";
import type { Projection } from "../store.ts";
import { selectReferences } from "../task-references.ts";
import type { ExtendedStepTarget, TeamContext } from "../commander-port.ts";
import type { EphemeralManagedRun, EphemeralStepSpec } from "./host-types.ts";
import { address, unifiedFor } from "./port-decisions.ts";
import {
  assertAllowedEphemeralPrefab,
  buildEphemeralWorkerDelegation,
  buildWorkerDelegation,
  defaultAllowedEphemeralPrefab,
  ephemeralPrefabFromAssignee,
  isEphemeralStepAssignee,
  parseEphemeralStepSpec,
  resolvePoolPrefabId,
  type StepWithDelegationBrief,
} from "./port-delegation.ts";

export function enforceRunBudget(
  env: TeamContext,
  s: Projection,
  current: G.OrderWrite,
  ctx: G.ToolCall,
  stepId: string,
  nodeUid: string,
  c: G.Change,
): void {
  const budgeted = isBudgetedOrder(current.order) && s.ledger.accounts.has(ctx.orderId);
  if (!budgeted) return;
  const orderAvailable = s.ledger.accounts.get(ctx.orderId)?.available ?? 0;
  const unified = unifiedFor(env, s, ctx.orderId);
  const available = unified.available;
  if (available <= 0) {
    throw new Error(
      `当前任务统一可用额 ${available} 微美元（订单可用 ${orderAvailable}，模型已消费 ${unified.modelSpent}、` +
      `已预留 ${unified.modelReserved}、未核实 ${unified.modelUnknown}；债务 ${unified.debtMicros}），` +
      "禁止新预留，请申请预算",
    );
  }
  const inFlightReserved = [...s.ledger.reservations.values()]
    .filter((hold) => hold.accountId === ctx.orderId && hold.forOrderId === ctx.orderId && hold.remaining > 0)
    .reduce((sum, hold) => sum + hold.remaining, 0);
  const runBudget = resolveManagedRunBudget();
  const plan = planRunStepReservation(available, runBudget, {
    activeSlots: current.order.limits.parallelism,
    poolMicros: available + inFlightReserved,
    runCostHistoryMicros: env.runCostHistoryMicros?.(nodeUid) ?? [],
  });
  if (plan.reserveMicros <= 0) {
    throw new Error(
      `当前任务统一可用额 ${available} 微美元不足以在保留指挥官 ${plan.commanderReserveMicros} ` +
      `与验收 ${plan.reviewReserveMicros} 微美元后按 ${plan.activeSlots} 个并行槽位启动步骤` +
      `（公平槽位 ${plan.fairShareMicros}，最小预留 ${runBudget.minRunMicros}），请申请预算`,
    );
  }
  c.ledger.push({
    kind: "reserve",
    entryId: "reserve/" + ctx.actionId,
    accountId: ctx.orderId,
    reservationId: ctx.actionId,
    forOrderId: ctx.orderId,
    stepId,
    micros: plan.reserveMicros,
  });
}

function dispatchEphemeralStep(input: {
  env: TeamContext;
  s: Projection;
  current: G.OrderWrite;
  c: G.Change;
  ctx: G.ToolCall;
  step: G.Step;
  stepId: string;
  target: ExtendedStepTarget;
  spec: EphemeralStepSpec;
  temporary: G.WorkerTuning | undefined;
  guidance: string | undefined;
}): void {
  const { env, s, current, c, ctx, step, stepId, target, spec, temporary, guidance } = input;
  if (!env.spawnEphemeralWorker) throw new Error("当前宿主未启用临时工人池");
  assertAllowedEphemeralPrefab(env, ctx.orderId, spec.prefabId);
  const workerId = spec.workerId ?? ephemeralWorkerIdFor(ctx.orderId, stepId);
  const worker = env.spawnEphemeralWorker(ctx.orderId, {
    workerId,
    stepId,
    prefabId: spec.prefabId,
    label: spec.label,
    ...(temporary?.model ?? spec.model ? { model: temporary?.model ?? spec.model } : {}),
    ...(temporary?.provider ?? spec.provider ? { provider: temporary?.provider ?? spec.provider } : {}),
    ...(spec.ownedPaths ? { ownedPaths: spec.ownedPaths } : {}),
    status: "idle",
  });
  step.assignee = {
    ...env.domain,
    chamberPath: [],
    nodeUid: worker.workerId,
    incarnation: `ephemeral:${worker.prefabId}`,
    kind: "worker",
  };
  step.status = "running";
  step.graphRevision = env.revision();
  enforceRunBudget(env, s, current, ctx, stepId, worker.workerId, c);
  const refs = selectReferences(s, current, stepId, target.references);
  if (refs.length) env.checkReferences?.(s, current, refs);
  const { brief, effectiveGuidance } = buildEphemeralWorkerDelegation(
    s, current, step, worker, refs, temporary, guidance,
  );
  (step as StepWithDelegationBrief).delegationBrief = brief;
  const request: EphemeralManagedRun = {
    ...env.domain,
    actionId: ctx.actionId,
    orderId: ctx.orderId,
    attempt: ctx.attempt,
    ...(refs.length ? { references: refs } : {}),
    ...(temporary ? { temporary } : {}),
    ...(effectiveGuidance ? { guidance: effectiveGuidance } : {}),
    stepId,
    expected: step.graphRevision,
    policyRevision: current.order.policyRevision,
    target: { mode: "run_single_node", nodeUid: worker.workerId },
    chamberPath: [],
    ephemeral: {
      workerId: worker.workerId,
      prefabId: worker.prefabId,
      label: worker.label,
      ...(worker.model ? { model: worker.model } : {}),
      ...(worker.provider ? { provider: worker.provider } : {}),
      ...(worker.ownedPaths?.length ? { ownedPaths: [...worker.ownedPaths] } : {}),
    },
    ...(worker.ownedPaths?.length ? { ownedPaths: [...worker.ownedPaths] } : {}),
  };
  c.effects.push({ kind: "run", effectId: ctx.actionId, orderId: ctx.orderId, attempt: ctx.attempt, request });
  c.receipt.outcome = "pending";
  c.receipt.ref = actionRunId(env.domain, ctx.actionId);
}

function buildWorkerCandidates(env: TeamContext, s: Projection, actor: G.Endpoint): {
  candidates: WorkerCandidate[];
  memberByRef: Map<string, G.Member>;
} {
  const inFlightByUid = new Map<string, number>();
  for (const row of s.orders.values()) {
    if (row.order.status !== "running" && row.order.status !== "issued") continue;
    for (const st of row.steps) {
      if (st.status === "running" && st.assignee.kind === "worker") {
        const uid = st.assignee.nodeUid;
        inFlightByUid.set(uid, (inFlightByUid.get(uid) ?? 0) + 1);
      }
    }
  }
  const graph = env.graph();
  const directWorkers = env.members(actor).filter(
    (m) => m.active && !m.commanderId && m.key.chamberPath.length === 0,
  );
  const memberByRef = new Map<string, G.Member>();
  const candidates: WorkerCandidate[] = directWorkers.map((m) => {
    memberByRef.set(m.memberRef, m);
    const node = graph.nodes[m.key.nodeUid];
    const providerId = node?.overrides?.provider;
    const modelId = node?.overrides?.model;
    return {
      memberRef: m.memberRef,
      nodeUid: m.key.nodeUid,
      prefabId: node?.prefabId,
      providerId,
      modelId,
      inFlightCount: inFlightByUid.get(m.key.nodeUid) ?? 0,
      providerHealth: env.providerHealth?.(providerId) ?? "healthy",
      recentErrorRate: env.workerErrorRate?.(m.key.nodeUid) ?? 0,
    };
  });
  return { candidates, memberByRef };
}

export function buildRunStepChange(input: {
  env: TeamContext;
  s: Projection;
  current: G.OrderWrite;
  c: G.Change;
  ctx: G.ToolCall;
  stepId: string;
  target: ExtendedStepTarget;
  rawMemberRef: string | undefined;
  isEphemeralCall: boolean;
  isPoolCall?: boolean;
  temporary: G.WorkerTuning | undefined;
  guidance: string | undefined;
}): void {
  const { env, s, current, c, ctx, stepId, target, rawMemberRef, isEphemeralCall, isPoolCall, temporary, guidance } = input;
  env.checkCostCircuitBreaker?.(ctx.orderId);
  const step = c.writes[0].steps.find((x) => x.id === stepId);
  if (step?.status === "blocked") {
    const runId = step.execution?.kind === "run" ? step.execution.runId : "";
    throw new Error(
      `步骤 ${stepId} 已受阻（${runId ? `原运行 ${runId}` : "无执行记录"}），` +
      "请先用 reviewStep 填写原因重做该步骤，或调整计划后再 runStep",
    );
  }

  // Scenario 3: Dynamic worker-pool load balancing (`pool:<prefabId>` / `pool:any`).
  const poolRef = parsePoolRef(rawMemberRef);
  const stepPoolPrefab = step ? poolPrefabFromAssignee(step.assignee) : undefined;
  if (isPoolCall || poolRef !== undefined || stepPoolPrefab !== undefined) {
    if (!step || step.status !== "ready") throw new Error("请选择当前已就绪的工作池步骤");
    if (!isPoolStepAssignee(step.assignee)) {
      throw new Error("该步骤已绑定固定/临时节点，不能改用 pool:* 负载均衡派发");
    }
    const mode = target.mode ?? "run_single_node";
    if (mode !== "run_single_node" && mode !== "run_to_node") {
      throw new Error("工作池步骤的 target.mode 只支持 run_single_node / run_to_node");
    }
    const requiredPrefab = poolRef
      ? resolvePoolPrefabId(env, ctx.orderId, normalizePoolPrefabAlias(poolRef.prefabId))
      : resolvePoolPrefabId(env, ctx.orderId, normalizePoolPrefabAlias(stepPoolPrefab ?? "any"));
    const normalizedStepPoolPrefab = stepPoolPrefab ? normalizePoolPrefabAlias(stepPoolPrefab) : undefined;
    if (normalizedStepPoolPrefab && normalizedStepPoolPrefab !== "any" && requiredPrefab !== "any" && requiredPrefab !== normalizedStepPoolPrefab) {
      throw new Error(`工作池目标「${requiredPrefab}」与计划步骤声明的工作池「${normalizedStepPoolPrefab}」不一致`);
    }
    const effectivePrefab = requiredPrefab !== "any" ? requiredPrefab : (normalizedStepPoolPrefab ?? "any");
    const { candidates, memberByRef } = buildWorkerCandidates(env, s, ctx.actor);
    const diffusion = env.diffusionPolicy?.(ctx.actor);
    const cursor = env.roundRobinCursors?.get(ctx.orderId) ?? 0;
    let burstPrefabId: string | undefined;
    if (env.spawnEphemeralWorker) {
      try {
        burstPrefabId = effectivePrefab !== "any"
          ? effectivePrefab
          : defaultAllowedEphemeralPrefab(env, ctx.orderId);
      } catch {
        burstPrefabId = undefined;
      }
    }
    const decision = selectWorkerForStep({
      candidates,
      requiredPrefabId: effectivePrefab,
      strategy: diffusion?.strategy ?? "least_loaded",
      allowEphemeralBurst: Boolean(env.spawnEphemeralWorker && burstPrefabId),
      roundRobinCursor: cursor,
      burstPrefabId,
    });
    env.roundRobinCursors?.set(ctx.orderId, decision.nextCursor);

    if (decision.kind === "ephemeral_burst") {
      if (mode !== "run_single_node") {
        throw new Error("工作池溢出至临时工人仅支持 run_single_node 模式");
      }
      const baseSpec: EphemeralStepSpec = target.ephemeral
        ? parseEphemeralStepSpec(target.ephemeral)
        : { prefabId: decision.prefabId, label: `${step.id} burst` };
      dispatchEphemeralStep({
        env,
        s,
        current,
        c,
        ctx,
        step,
        stepId,
        target,
        spec: {
          ...baseSpec,
          workerId: baseSpec.workerId ?? ephemeralWorkerIdFor(ctx.orderId, stepId),
        },
        temporary,
        guidance,
      });
      return;
    }

    if (decision.kind === "none") {
      throw new Error(`工作池派发失败：${decision.reason}`);
    }

    const chosenMember = memberByRef.get(decision.worker.memberRef);
    if (!chosenMember) throw new Error("工作池选中的静态工作节点已不可用");
    step.assignee = address(chosenMember);
    step.status = "running";
    step.graphRevision = env.revision();
    enforceRunBudget(env, s, current, ctx, stepId, chosenMember.key.nodeUid, c);
    const refs = selectReferences(s, current, stepId, target.references);
    if (refs.length) env.checkReferences?.(s, current, refs);
    const concreteTarget: G.StepTarget = {
      mode,
      memberRef: chosenMember.memberRef,
      ...(temporary ? { temporary } : {}),
      ...(target.references ? { references: target.references } : {}),
      ...(guidance ? { guidance } : {}),
    };
    const { brief, effectiveGuidance } = buildWorkerDelegation(
      env, s, current, step, chosenMember.key.nodeUid, concreteTarget, refs, temporary, guidance,
    );
    (step as StepWithDelegationBrief).delegationBrief = brief;
    const request: G.ManagedRun = {
      ...env.domain,
      actionId: ctx.actionId,
      orderId: ctx.orderId,
      attempt: ctx.attempt,
      ...(refs.length ? { references: refs } : {}),
      ...(temporary ? { temporary } : {}),
      ...(effectiveGuidance ? { guidance: effectiveGuidance } : {}),
      stepId,
      expected: step.graphRevision,
      policyRevision: current.order.policyRevision,
      target: { mode: concreteTarget.mode, nodeUid: chosenMember.key.nodeUid },
      chamberPath: chosenMember.key.chamberPath,
    };
    c.effects.push({ kind: "run", effectId: ctx.actionId, orderId: ctx.orderId, attempt: ctx.attempt, request });
    c.receipt.outcome = "pending";
    c.receipt.ref = actionRunId(env.domain, ctx.actionId);
    return;
  }

  if (isEphemeralCall || (step && isEphemeralStepAssignee(step.assignee))) {
    if (!step || step.status !== "ready") throw new Error("请选择当前已就绪的临时工作步骤");
    if (!isEphemeralStepAssignee(step.assignee)) {
      throw new Error("该步骤已分配给固定节点，不能改用临时工人执行");
    }
    if (!env.spawnEphemeralWorker) throw new Error("当前宿主未启用临时工人池");
    const mode = target.mode ?? "run_single_node";
    if (mode !== "run_single_node") throw new Error("临时工人步骤仅支持 run_single_node 模式");

    const existingWorkers = env.ephemeralWorkers?.(ctx.orderId) ?? [];
    const refSuffix = rawMemberRef?.startsWith("ephemeral:") ? rawMemberRef.slice("ephemeral:".length).trim() : undefined;
    const existingByRef = refSuffix ? existingWorkers.find((w) => w.workerId === refSuffix) : undefined;
    const stepNodeUid = step.assignee.nodeUid;
    const existingByNode = existingWorkers.find((w) => w.workerId === stepNodeUid);
    const plannedPrefab = ephemeralPrefabFromAssignee(step.assignee);

    let spec: EphemeralStepSpec;
    if (target.ephemeral !== undefined) {
      spec = parseEphemeralStepSpec(target.ephemeral);
    } else if (existingByRef ?? existingByNode) {
      const matched = (existingByRef ?? existingByNode)!;
      spec = {
        prefabId: matched.prefabId,
        label: matched.label,
        ...(matched.model ? { model: matched.model } : {}),
        ...(matched.provider ? { provider: matched.provider } : {}),
        ...(matched.ownedPaths ? { ownedPaths: matched.ownedPaths } : {}),
        workerId: matched.workerId,
      };
    } else if (plannedPrefab) {
      spec = { prefabId: plannedPrefab, label: `${step.id} 临时工人` };
    } else {
      throw new Error("临时工人步骤必须提供 target.ephemeral 或有效的已派生临时工人 memberRef");
    }

    dispatchEphemeralStep({
      env,
      s,
      current,
      c,
      ctx,
      step,
      stepId,
      target,
      spec: {
        ...spec,
        workerId: spec.workerId ?? existingByRef?.workerId ?? stepNodeUid ?? ephemeralWorkerIdFor(ctx.orderId, stepId),
      },
      temporary,
      guidance,
    });
    return;
  }

  const m = env.members(ctx.actor).find((x) => x.memberRef === target.memberRef);
  if (!step || step.status !== "ready" || !m || m.commanderId || !canonicalDeepEqual(step.assignee, address(m)) ||
      !["run_to_node", "run_single_node"].includes(String(target.mode))) {
    throw new Error("请选择当前步骤的直属工作节点");
  }
  step.status = "running";
  step.graphRevision = env.revision();
  enforceRunBudget(env, s, current, ctx, stepId, m.key.nodeUid, c);
  const refs = selectReferences(s, current, stepId, target.references);
  if (refs.length) env.checkReferences?.(s, current, refs);
  const concreteTarget: G.StepTarget = {
    mode: target.mode!,
    memberRef: target.memberRef!,
    ...(temporary ? { temporary } : {}),
    ...(target.references ? { references: target.references } : {}),
    ...(guidance ? { guidance } : {}),
  };
  const { brief, effectiveGuidance } = buildWorkerDelegation(
    env, s, current, step, m.key.nodeUid, concreteTarget, refs, temporary, guidance,
  );
  (step as StepWithDelegationBrief).delegationBrief = brief;
  const request: G.ManagedRun = {
    ...env.domain,
    actionId: ctx.actionId,
    orderId: ctx.orderId,
    attempt: ctx.attempt,
    ...(refs.length ? { references: refs } : {}),
    ...(temporary ? { temporary } : {}),
    ...(effectiveGuidance ? { guidance: effectiveGuidance } : {}),
    stepId,
    expected: step.graphRevision,
    policyRevision: current.order.policyRevision,
    target: { mode: concreteTarget.mode, nodeUid: m.key.nodeUid },
    chamberPath: m.key.chamberPath,
  };
  c.effects.push({ kind: "run", effectId: ctx.actionId, orderId: ctx.orderId, attempt: ctx.attempt, request });
  c.receipt.outcome = "pending";
  c.receipt.ref = actionRunId(env.domain, ctx.actionId);
}
