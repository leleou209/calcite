/**
 * F-05 · Explicit Pre-arranged Dispatch Registry & Post-Turn Evaluator
 * extracted from `host/index.ts` to keep every module <= 800 lines.
 */
import { canonicalJson, sha256Hex, type Governance as G } from "@calcite/contract";
import { fixedTeamPort, type ExtendedStepTarget, type TeamContext } from "../commander-port.ts";
import { isPoolStepAssignee } from "../load-balancer.ts";
import {
  evaluatePrearrangedDispatches,
  type PrearrangedDispatch,
  type PrearrangedEvaluationResult,
} from "../prearranged-plan.ts";
import { ancestorExpired, takenOverByUser, type Projection } from "../store.ts";
import type { EphemeralStepSpec, HostQueriesApi, HostRuntimeContext } from "./host-types.ts";
import { isEphemeralStepAssignee } from "./port-delegation.ts";

export interface RegisterPrearrangedInput {
  id?: string;
  stepId: string;
  targetRef: string;
  needsStepIds?: readonly string[];
  approvedBy: string;
  approvedAt?: string | number;
  params?: Readonly<Record<string, unknown>>;
  preSignReport?: boolean;
}

export function createHostPrearranged(ctx: HostRuntimeContext) {
  const { workspace, domain, store, now, assertOpen, policyFor } = ctx;
  const prearrangedByOrder = new Map<string, PrearrangedDispatch[]>();

  function permissionDigestFor(s: Projection, orderId: string): string {
    const write = s.orders.get(orderId);
    if (!write) return "";
    const pol = policyFor(orderId);
    return sha256Hex(canonicalJson({
      policyRevision: write.order.policyRevision,
      policy: pol ?? null,
    }));
  }

  function goalDigestFor(write: G.OrderWrite): string {
    return sha256Hex(canonicalJson({
      objective: write.order.objective,
      criteria: write.order.criteria,
      requirements: write.order.requirements ?? [],
      goals: write.goals.map((g) => ({ id: g.id, title: g.title, voided: g.status === "void" })),
    }));
  }

  function invalidatePrearranged(orderIds: readonly string[]): number {
    let removed = 0;
    for (const orderId of orderIds) {
      const list = prearrangedByOrder.get(orderId);
      if (list && list.length > 0) {
        removed += list.length;
        prearrangedByOrder.delete(orderId);
      }
    }
    return removed;
  }

  function registerPrearranged(orderId: string, input: RegisterPrearrangedInput): PrearrangedDispatch {
    assertOpen();
    if (input.preSignReport === true) {
      throw new Error("预安排计划严禁预签未来报告");
    }
    const approvedBy = typeof input.approvedBy === "string" ? input.approvedBy.trim() : "";
    if (!approvedBy) {
      throw new Error("预安排派发必须由负责主体显式确认");
    }
    const s = store.snapshot();
    const write = s.orders.get(orderId);
    if (!write) throw new Error(`找不到目标任务：${orderId}`);
    if (
      ["accepted", "cancelled", "superseded"].includes(write.order.status) ||
      write.order.hold === "paused" ||
      takenOverByUser(s, orderId)
    ) {
      throw new Error("当前任务已结束、暂停或处于人工接管状态，不能登记预安排派发");
    }
    const step = write.steps.find((item) => item.id === input.stepId);
    if (!step) throw new Error(`预安排步骤不存在：${input.stepId}`);
    const targetRef = typeof input.targetRef === "string" ? input.targetRef.trim() : "";
    if (!targetRef) throw new Error("预安排派发缺少目标节点引用");
    const id = input.id?.trim() ||
      `pre_${sha256Hex(canonicalJson([orderId, input.stepId, targetRef, write.order.revision])).slice(0, 16)}`;
    const entry: PrearrangedDispatch = {
      id,
      stepId: input.stepId,
      targetRef,
      needsStepIds: input.needsStepIds !== undefined ? [...input.needsStepIds] : [...step.needs],
      approvedBy,
      approvedAt: input.approvedAt ?? now(),
      planRevision: write.order.revision,
      currentPlanRevision: write.order.revision,
      attemptId: write.order.attempt,
      permissionDigest: permissionDigestFor(s, orderId),
      goalDigest: goalDigestFor(write),
      ...(input.params ? { params: { ...input.params } } : {}),
      preSignReport: false,
    };
    const list = prearrangedByOrder.get(orderId) ?? [];
    const idx = list.findIndex((item) => item.id === id);
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    prearrangedByOrder.set(orderId, list);
    return structuredClone(entry);
  }

  function evaluatePrearranged(orderId: string): PrearrangedEvaluationResult {
    const rawList = prearrangedByOrder.get(orderId);
    if (!rawList || rawList.length === 0) {
      return {
        unlocked: [],
        waiting: [],
        blocked: [],
        invalidatedIds: [],
        ignoredNonAuthorizationsCount: 0,
        canPreSignReports: false,
      };
    }
    const s = store.snapshot();
    const write = s.orders.get(orderId);
    const completedStepIds = write
      ? write.steps.filter((step) => step.status === "accepted").map((step) => step.id)
      : [];
    const cancelledOrSuperseded =
      !write ||
      ["accepted", "cancelled", "superseded"].includes(write.order.status) ||
      write.order.hold === "paused" ||
      takenOverByUser(s, orderId);

    if (write) {
      for (const item of rawList) {
        const step = write.steps.find((st) => st.id === item.stepId);
        if (!step) {
          item.currentPlanRevision = write.order.revision + 1;
        } else if (
          step.execution !== undefined ||
          step.status === "running" ||
          step.status === "review" ||
          step.status === "accepted"
        ) {
          item.alreadyDispatched = true;
        }
      }
    }

    const result = evaluatePrearrangedDispatches({
      orderRevision: write?.order.revision ?? 0,
      activeAttemptId: write?.order.attempt ?? 0,
      approvedArrangements: rawList,
      completedStepIds,
      cancelledOrSuperseded,
      permissionDigest: permissionDigestFor(s, orderId),
      ...(write ? { currentGoalDigest: goalDigestFor(write) } : {}),
    });

    if (result.invalidatedIds.length > 0) {
      const dead = new Set(result.invalidatedIds);
      const remaining = rawList.filter((item) => !dead.has(item.id));
      if (remaining.length > 0) prearrangedByOrder.set(orderId, remaining);
      else prearrangedByOrder.delete(orderId);
    }

    const readyUnlocked = write
      ? result.unlocked.filter((item) => {
          const step = write.steps.find((st) => st.id === item.stepId);
          return step !== undefined && step.status === "ready" && step.execution === undefined;
        })
      : [];
    return { ...result, unlocked: readyUnlocked };
  }

  function evaluateAllPrearranged(): Record<string, PrearrangedEvaluationResult> {
    const out: Record<string, PrearrangedEvaluationResult> = {};
    for (const orderId of [...prearrangedByOrder.keys()]) {
      out[orderId] = evaluatePrearranged(orderId);
    }
    return out;
  }

  function markPrearrangedDispatched(orderId: string, arrangementId: string): void {
    const list = prearrangedByOrder.get(orderId);
    const target = list?.find((item) => item.id === arrangementId);
    if (target) target.alreadyDispatched = true;
  }

  async function dispatchPostTurnPrearranged(
    turnCtx: G.TurnContext,
    portDeps: TeamContext,
    queries: HostQueriesApi,
  ): Promise<void> {
    const postPrearranged = evaluatePrearranged(turnCtx.orderId);
    if (postPrearranged.unlocked.length === 0) return;
    const directMembers = queries.members(turnCtx.actor);
    for (const arr of postPrearranged.unlocked) {
      const snapNow = store.snapshot();
      const orderNow = snapNow.orders.get(turnCtx.orderId);
      if (
        !orderNow ||
        orderNow.order.status !== "running" ||
        orderNow.order.hold ||
        ancestorExpired(snapNow, turnCtx.orderId, now()) !== undefined
      ) {
        break;
      }
      const stepNow = orderNow.steps.find((st) => st.id === arr.stepId);
      if (!stepNow || stepNow.status !== "ready" || stepNow.execution !== undefined || stepNow.assignee.kind !== "worker") {
        continue;
      }
      const stepAssignee = stepNow.assignee;
      const mode = arr.params?.mode === "run_to_node" ? "run_to_node" : "run_single_node";
      const guidance = typeof arr.params?.guidance === "string" && arr.params.guidance.trim()
        ? arr.params.guidance.trim()
        : undefined;

      let stepTarget: ExtendedStepTarget | undefined;
      if (isPoolStepAssignee(stepAssignee)) {
        const expectedPoolRef = stepAssignee.incarnation;
        if (arr.targetRef === expectedPoolRef || arr.targetRef === "pool:any" || arr.targetRef.startsWith("pool:")) {
          stepTarget = {
            mode,
            memberRef: arr.targetRef.startsWith("pool:") ? arr.targetRef : expectedPoolRef,
            ...(guidance ? { guidance } : {}),
          };
        }
      } else if (isEphemeralStepAssignee(stepAssignee)) {
        const paramSpec =
          arr.params?.ephemeral && typeof arr.params.ephemeral === "object" && !Array.isArray(arr.params.ephemeral)
            ? (arr.params.ephemeral as EphemeralStepSpec)
            : undefined;
        const expectedRef = `ephemeral:${stepAssignee.nodeUid}`;
        if (
          paramSpec ||
          arr.targetRef === "ephemeral" ||
          arr.targetRef === expectedRef ||
          arr.targetRef === stepAssignee.incarnation ||
          arr.targetRef === stepAssignee.nodeUid ||
          arr.targetRef.startsWith("ephemeral:")
        ) {
          stepTarget = {
            mode: "run_single_node",
            ...(paramSpec ? { ephemeral: paramSpec } : { memberRef: expectedRef }),
            ...(guidance ? { guidance } : {}),
          };
        }
      } else {
        const member = directMembers.find((m) =>
          !m.commanderId &&
          m.key.nodeUid === stepAssignee.nodeUid &&
          m.incarnation === stepAssignee.incarnation &&
          (arr.targetRef === m.memberRef ||
            arr.targetRef === m.key.nodeUid ||
            arr.targetRef === `worker:${m.key.nodeUid}`),
        );
        if (member) {
          stepTarget = { mode, memberRef: member.memberRef, ...(guidance ? { guidance } : {}) };
        }
      }
      if (!stepTarget) continue;

      const actionId = `prearranged/${turnCtx.orderId}/${arr.id}/${arr.attemptId}`;
      const startedMs = now();
      try {
        const freshCtx: G.TurnContext = { ...turnCtx, revision: orderNow.order.revision };
        const autoPort = fixedTeamPort(portDeps, freshCtx, []);
        await autoPort.runStep(
          { ...freshCtx, actionId },
          arr.stepId,
          stepTarget,
        );
        markPrearrangedDispatched(turnCtx.orderId, arr.id);
        workspace.onTurnEvent?.({
          domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
          at: now(), type: "tool", tool: "prearranged-dispatch", ok: true, wrote: true,
          actionId, durationMs: Math.max(0, now() - startedMs),
        });
      } catch (err) {
        workspace.onTurnEvent?.({
          domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
          at: now(), type: "tool", tool: "prearranged-dispatch", ok: false, wrote: false,
          actionId, durationMs: Math.max(0, now() - startedMs),
          error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
      }
    }
  }

  return {
    registerPrearranged,
    invalidatePrearranged,
    evaluatePrearranged,
    evaluateAllPrearranged,
    markPrearrangedDispatched,
    dispatchPostTurnPrearranged,
  };
}
