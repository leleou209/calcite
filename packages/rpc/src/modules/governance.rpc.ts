/**
 * @calcite/rpc v2 —— 监督 / 治理八入口 / 兼容 v1 的 plan · preflight · intervention 域模块。
 */
import type { Governance as G } from "@calcite/contract";
import {
  answerPreflight,
  applyPlan,
  approvePlan,
  createIntervention,
  createPlan,
  createPreflight,
  rejectPlan,
  setInterventionStatus,
  type SupervisionStore,
} from "@calcite/supervision";
import type { RpcV2Deps } from "./ports.ts";
import {
  GOV_CRITERIA,
  GOV_DECISION,
  GOV_DOMAIN,
  GOV_LIMITS,
  GOV_MUTATION,
  GOV_POLICY,
  S,
  need,
} from "./schemas.ts";
import type { RpcDomainModule } from "./types.ts";

function requireStore(deps: RpcV2Deps): SupervisionStore {
  return need("supervise", deps.getSupervisionStore?.() ?? deps.supervisionStore);
}

function mustPlan(ss: SupervisionStore, planId: string) {
  const plan = ss.getPlan(planId);
  if (!plan) throw new Error(`计划不存在：${planId}`);
  return plan;
}

function saveMutated(
  ss: SupervisionStore,
  planId: string,
  fn: (plan: ReturnType<typeof mustPlan>) => ReturnType<typeof approvePlan>,
) {
  const next = fn(mustPlan(ss, planId));
  ss.savePlan(next);
  return next;
}

function saveIntervention(ss: SupervisionStore, id: string, status: "applied" | "discarded") {
  const iv = ss.getIntervention(id);
  if (!iv) throw new Error(`干预不存在：${id}`);
  const next = setInterventionStatus(iv, status);
  ss.saveIntervention(next);
  return next;
}

export const governanceRpcModule: RpcDomainModule = {
  domain: "governance",
  methods: {
    // ── supervise ──
    "supervise.pending": {
      schema: {},
      handler: (_p, deps) => need("supervise", deps.supervise).pending(),
    },
    "supervise.answer_gate": {
      schema: {},
      handler: (p, deps) => need("supervise", deps.supervise).answerGate(p),
    },

    // ── governance（G18）──
    "governance.start": {
      schema: {
        ...GOV_DOMAIN,
        threadId: { type: "string" },
        objective: { type: "string" },
        criteria: GOV_CRITERIA,
        limits: { ...GOV_LIMITS, optional: true },
        deadlineMs: { type: "number", optional: true },
        mode: { type: "string" },
        policy: GOV_POLICY,
        idempotencyKey: { type: "string" },
      },
      handler: (p, deps) =>
        need("governance", deps.governance).start(
          p as unknown as Parameters<G.GovernanceRpc["governance.start"]>[0],
        ),
    },
    "governance.view": {
      schema: {
        ...GOV_DOMAIN,
        orderId: { ...S.graphId, optional: true },
        cursor: { type: "string", optional: true },
        limit: { type: "number", optional: true },
        previewRef: { type: "string", optional: true },
      },
      handler: (p, deps) =>
        need("governance", deps.governance).view(
          p as unknown as Parameters<G.GovernanceRpc["governance.view"]>[0],
        ),
    },
    "governance.control": {
      schema: {
        ...GOV_MUTATION,
        action: { type: "string" },
        reason: { type: "string" },
        deadlineMs: { type: "any", optional: true },
        resumeAfterChange: { type: "boolean", optional: true },
        includeLegacyChildren: { type: "boolean", optional: true },
      },
      handler: (p, deps) =>
        need("governance", deps.governance).control(
          p as unknown as Parameters<G.GovernanceRpc["governance.control"]>[0],
        ),
    },
    "governance.review": {
      schema: {
        ...GOV_MUTATION,
        attempt: { type: "number" },
        reportId: { type: "string" },
        reportSeq: { type: "number" },
        decision: GOV_DECISION,
      },
      handler: (p, deps) =>
        need("governance", deps.governance).review(
          p as unknown as Parameters<G.GovernanceRpc["governance.review"]>[0],
        ),
    },
    "governance.request": {
      schema: {
        ...GOV_MUTATION,
        input: {
          type: "object",
          fields: {
            kind: { type: "string" },
            reason: { type: "string" },
            stepId: { type: "string", optional: true },
            additionalMicros: { type: "number", optional: true },
            question: { type: "string", optional: true },
            requestedPrefabIds: { type: "array", optional: true },
          },
        },
      },
      handler: (p, deps) =>
        need("governance", deps.governance).request(
          p as unknown as Parameters<G.GovernanceRpc["governance.request"]>[0],
        ),
    },
    "governance.resolve": {
      schema: {
        ...GOV_MUTATION,
        resolution: {
          type: "object",
          fields: {
            requestId: { type: "string" },
            expectedRequestRevision: { type: "number" },
            digest: { type: "string" },
            outcome: { type: "string" },
            reason: { type: "string" },
          },
        },
      },
      handler: (p, deps) =>
        need("governance", deps.governance).resolve(
          p as unknown as Parameters<G.GovernanceRpc["governance.resolve"]>[0],
        ),
    },
    "governance.policy": {
      schema: {
        ...GOV_MUTATION,
        expectedPolicyRevision: { type: "number" },
        policy: GOV_POLICY,
      },
      handler: (p, deps) =>
        need("governance", deps.governance).policy(
          p as unknown as Parameters<G.GovernanceRpc["governance.policy"]>[0],
        ),
    },
    "governance.action": {
      schema: {
        ...GOV_DOMAIN,
        idempotencyKey: { type: "string" },
      },
      handler: (p, deps) =>
        need("governance", deps.governance).action(
          p as unknown as Parameters<G.GovernanceRpc["governance.action"]>[0],
        ),
    },

    // ── plan / preflight / intervention（兼容 v1）──
    "plan.create": {
      schema: { title: { type: "string" }, steps: { type: "array" } },
      handler: (p, deps) => {
        const plan = createPlan({
          title: p.title as string,
          steps: p.steps as any[],
          graphId: p.graphId as string | undefined,
          runId: p.runId as string | undefined,
        });
        requireStore(deps).savePlan(plan);
        return plan;
      },
    },
    "plan.get": {
      schema: { planId: { type: "string" } },
      handler: (p, deps) => mustPlan(requireStore(deps), p.planId as string),
    },
    "plan.list": {
      schema: {},
      handler: (_p, deps) => requireStore(deps).listPlans(),
    },
    "plan.approve": {
      schema: { planId: { type: "string" } },
      handler: (p, deps) => saveMutated(requireStore(deps), p.planId as string, approvePlan),
    },
    "plan.reject": {
      schema: { planId: { type: "string" } },
      handler: (p, deps) => saveMutated(requireStore(deps), p.planId as string, rejectPlan),
    },
    "plan.apply": {
      schema: { planId: { type: "string" } },
      handler: (p, deps) => saveMutated(requireStore(deps), p.planId as string, applyPlan),
    },
    "preflight.create": {
      schema: { graphId: S.graphId, questions: { type: "array" } },
      handler: (p, deps) => {
        const pf = createPreflight(p.graphId as string, p.questions as string[]);
        requireStore(deps).savePreflight(pf);
        return pf;
      },
    },
    "preflight.get": {
      schema: { preflightId: { type: "string" } },
      handler: (p, deps) => {
        const pf = requireStore(deps).getPreflight(p.preflightId as string);
        if (!pf) throw new Error(`预检不存在：${p.preflightId}`);
        return pf;
      },
    },
    "preflight.answer": {
      schema: {
        preflightId: { type: "string" },
        questionId: { type: "string" },
        answer: { type: "string" },
      },
      handler: (p, deps) => {
        const ss = requireStore(deps);
        const pf = ss.getPreflight(p.preflightId as string);
        if (!pf) throw new Error(`预检不存在：${p.preflightId}`);
        const next = answerPreflight(pf, p.questionId as string, p.answer as string);
        ss.savePreflight(next);
        return next;
      },
    },
    "intervention.create": {
      schema: { runId: S.runId, targetId: { type: "string" }, patch: { type: "string" } },
      handler: (p, deps) => {
        const iv = createIntervention({
          runId: p.runId as string,
          target: p.target as any,
          targetId: p.targetId as string,
          patch: p.patch as string,
          note: p.note as string | undefined,
        });
        requireStore(deps).saveIntervention(iv);
        return iv;
      },
    },
    "intervention.list": {
      schema: { runId: { ...S.runId, optional: true } },
      handler: (p, deps) => requireStore(deps).listInterventions(p.runId as string | undefined),
    },
    "intervention.apply": {
      schema: { interventionId: { type: "string" } },
      handler: (p, deps) => saveIntervention(requireStore(deps), p.interventionId as string, "applied"),
    },
    "intervention.discard": {
      schema: { interventionId: { type: "string" } },
      handler: (p, deps) => saveIntervention(requireStore(deps), p.interventionId as string, "discarded"),
    },
  },
};
