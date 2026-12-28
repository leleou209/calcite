/**
 * Delegation brief composition, rework cap tracking, and ephemeral step resolution
 * extracted from `commander-port.ts` to keep every module cohesive and <= 800 lines.
 */
import {
  canonicalDeepEqual,
  resolveNodeClass,
  type Governance as G,
} from "@calcite/contract";
import {
  composeDelegationBrief,
  type ComposedDelegationBrief,
  type DelegationBriefStyle,
  type DelegationMaterialVersion,
  type DelegationModelSource,
} from "../delegation-brief.ts";
import {
  ephemeralWorkerIdFor,
  type EphemeralWorkerRecord,
} from "../ephemeral-pool.ts";
import { isPoolStepAssignee, parsePoolRef } from "../load-balancer.ts";
import type { Projection } from "../store.ts";
import { isRecord, unexpectedKey } from "../validate-input.ts";
import type { TeamContext } from "../commander-port.ts";
import type { EphemeralStepSpec } from "./host-types.ts";

/** 持久化在步骤 / 子订单上的自适应派工单元数据（供 governance.view 审计投影消费）。 */
export interface RecordedDelegationBrief {
  targetKind: ComposedDelegationBrief["targetKind"];
  ownerNodeUid: string;
  style?: ComposedDelegationBrief["style"];
  originalBriefText: string | null;
  materialVersions: DelegationMaterialVersion[];
  effectiveProvider: string | null;
  effectiveModel: string | null;
  modelSource: DelegationModelSource;
  modelIsExpectedOnly: boolean;
  isReview: boolean;
  conclusionPreFilled: false;
  coreContract: ComposedDelegationBrief["coreContract"];
  functionalPayload?: ComposedDelegationBrief["functionalPayload"];
}

/** SW-2：单个工作步骤默认最大本地返工次数（超出后禁止继续 runStep ↔ reviewStep(rework) 无限循环）。 */
export const DEFAULT_MAX_STEP_REWORKS = 3;

export interface StepReworkEscalationHint {
  kind: "support";
  stepId: string;
  reworkCount: number;
  maxStepReworks: number;
  lastRunId: string;
  lastReason: string;
  message: string;
}

export type OrderWithDelegationBrief = G.Order & { delegationBrief?: RecordedDelegationBrief };
export type StepWithDelegationBrief = G.Step & {
  delegationBrief?: RecordedDelegationBrief;
  reworkCount?: number;
  reworkEscalationHint?: StepReworkEscalationHint;
};
type LimitsWithStepReworks = G.Limits & { maxStepReworks?: number };

const FUNCTIONAL_CLASSES: ReadonlySet<string> = new Set([
  "script", "resource", "delivery", "bundle_ops", "collection",
  "knowledge", "media_image", "media_video", "wiring", "trigger",
]);

function maxStepReworksFor(order: G.Order): number {
  const configured = (order.limits as LimitsWithStepReworks | undefined)?.maxStepReworks;
  return typeof configured === "number" && Number.isSafeInteger(configured) && configured >= 0
    ? configured
    : DEFAULT_MAX_STEP_REWORKS;
}

export function recordLocalStepRework(
  step: G.Step,
  order: G.Order,
  stepId: string,
  runId: string,
  reason: string,
): void {
  const meta = step as StepWithDelegationBrief;
  const maxStepReworks = maxStepReworksFor(order);
  const currentCount = typeof meta.reworkCount === "number" && Number.isSafeInteger(meta.reworkCount) && meta.reworkCount >= 0
    ? meta.reworkCount
    : 0;
  const trimmedReason = reason.trim();
  if (currentCount >= maxStepReworks) {
    const hint: StepReworkEscalationHint = {
      kind: "support",
      stepId,
      reworkCount: currentCount,
      maxStepReworks,
      lastRunId: runId,
      lastReason: trimmedReason,
      message: `步骤 ${stepId} 已达到本地返工上限（${currentCount}/${maxStepReworks}），禁止继续循环返工，请发起 support 升级或调整计划。`,
    };
    const err = new Error(
      `步骤 ${stepId} 已达到本地返工上限（${currentCount}/${maxStepReworks}），禁止继续 runStep ↔ reviewStep(rework) 无限循环；` +
      `请通过 requestSupport(kind: "support") 向上级/用户请求支持（support escalation hint），或调整计划后再推进。`,
    ) as Error & { code?: string; escalationHint?: StepReworkEscalationHint };
    err.code = "STEP_REWORK_CAP_EXCEEDED";
    err.escalationHint = hint;
    throw err;
  }
  const nextCount = currentCount + 1;
  meta.reworkCount = nextCount;
  if (nextCount >= maxStepReworks) {
    meta.reworkEscalationHint = {
      kind: "support",
      stepId,
      reworkCount: nextCount,
      maxStepReworks,
      lastRunId: runId,
      lastReason: trimmedReason,
      message: `步骤 ${stepId} 已用尽全部本地返工次数（${nextCount}/${maxStepReworks}）；若本次仍未通过验收，请改为发起 support 求助或重编计划。`,
    };
  }
}

function nodeOf(env: TeamContext, uid: string) {
  try {
    return env.graph()?.nodes?.[uid];
  } catch {
    return undefined;
  }
}

export function toMaterialVersions(s: Projection, refs: readonly G.TaskReference[]): DelegationMaterialVersion[] {
  return refs.map((ref) => {
    let version = ref.revision !== undefined ? `rev-${ref.revision}` : "current";
    if (ref.source === "work") {
      const report = s.reports.get(ref.ref);
      const committed = !report
        ? [...s.results.values()].find((r) => r.state === "committed" && r.ref === ref.ref)
        : undefined;
      version = report
        ? `seq-${report.seq}`
        : committed?.state === "committed"
          ? `sha256:${committed.digest.slice(0, 12)}`
          : version;
    }
    return { ref: ref.ref, version, source: ref.source, ...(ref.purpose ? { purpose: ref.purpose } : {}) };
  });
}

export function latestReworkReason(s: Projection, orderId: string): string | undefined {
  let latest: string | undefined;
  for (const list of s.rulings.values()) {
    for (const r of list) {
      if (r.target.orderId === orderId && ["rework", "supplement", "revise"].includes(r.decision.kind) && "reason" in r.decision) {
        latest = r.decision.reason;
      }
    }
  }
  return latest;
}

function toRecordedBrief(composed: ComposedDelegationBrief, originalBriefText: string | null): RecordedDelegationBrief {
  return {
    targetKind: composed.targetKind,
    ownerNodeUid: composed.ownerNodeUid,
    ...(composed.style !== undefined ? { style: composed.style } : {}),
    originalBriefText,
    materialVersions: composed.coreContract.materialVersions,
    effectiveProvider: composed.modelProvenance.effectiveProvider,
    effectiveModel: composed.modelProvenance.effectiveModel,
    modelSource: composed.modelProvenance.modelSource,
    modelIsExpectedOnly: composed.modelProvenance.isExpectedOnly,
    isReview: composed.isReview,
    conclusionPreFilled: false,
    coreContract: composed.coreContract,
    ...(composed.functionalPayload !== undefined ? { functionalPayload: composed.functionalPayload } : {}),
  };
}

export function buildCommanderDelegation(
  env: TeamContext,
  s: Projection,
  current: G.OrderWrite,
  step: G.Step,
  childOrder: G.Order,
  childLimits: G.Limits,
  objective: string,
  criteria: G.Order["criteria"],
  refs: readonly G.TaskReference[],
): RecordedDelegationBrief {
  const ownerNodeUid = childOrder.assignee.kind === "commander" ? childOrder.assignee.nodeUid : childOrder.id;
  const node = nodeOf(env, ownerNodeUid);
  const prior = [...s.orders.values()].filter(
    (w) => w.order.parent?.orderId === current.order.id && canonicalDeepEqual(w.order.assignee, childOrder.assignee),
  );
  let priorMissDetail: string | undefined;
  for (const p of prior) priorMissDetail = latestReworkReason(s, p.order.id) ?? priorMissDetail;
  if (!priorMissDetail && current.order.attempt > 1) priorMissDetail = latestReworkReason(s, current.order.id);
  const style: DelegationBriefStyle = priorMissDetail || current.order.attempt > 1 ||
    prior.some((w) => w.order.parent?.stepId === step.id && ["cancelled", "superseded"].includes(w.order.status))
    ? "prior_miss"
    : prior.some((w) => w.order.status === "accepted")
      ? "familiar"
      : "standard";
  let caps: string[] = [];
  try {
    caps = env.capabilities(current.order.id, "").map((cap) => cap.prefabId);
  } catch {
    /* ignore */
  }
  const done = step.needs
    .map((id) => current.steps.find((i) => i.id === id && i.status === "accepted"))
    .filter((i): i is G.Step => Boolean(i));
  const criteriaLines = criteria.map((c) => `${c.id}: ${c.text.trim()}`);
  const composed = composeDelegationBrief({
    targetKind: "commander",
    ownerNodeUid,
    style,
    goal: objective,
    deliverables: criteriaLines,
    permissionBoundary: [
      `mode:${childOrder.mode}`,
      `policyRevision:${childOrder.policyRevision}`,
      `limits:maxNodes=${childLimits.maxNodes},maxDepth=${childLimits.maxDepth},parallelism=${childLimits.parallelism}`,
      ...(caps.length ? [`prefabs:${caps.slice(0, 8).join(",")}`] : []),
    ],
    evidenceRequirements: criteriaLines,
    materialVersions: toMaterialVersions(s, refs),
    ...(done.length ? { completedContext: done.map((i) => `${i.id}: ${i.expected}`).join("; "), keyInputs: done.map((i) => i.expected) } : {}),
    ...(priorMissDetail ? { priorMissDetail } : {}),
    ...(node?.overrides?.provider ? { effectiveProvider: node.overrides.provider } : {}),
    ...(node?.overrides?.model ? { effectiveModel: node.overrides.model } : {}),
    modelSource: node?.overrides?.provider || node?.overrides?.model ? "explicit" : "unknown",
    modelIsExpectedOnly: true,
  });
  return toRecordedBrief(composed, composed.guidanceText ?? null);
}

export function buildWorkerDelegation(
  env: TeamContext,
  s: Projection,
  current: G.OrderWrite,
  step: G.Step,
  nodeUid: string,
  target: G.StepTarget,
  refs: readonly G.TaskReference[],
  temporary: G.WorkerTuning | undefined,
  guidance: string | undefined,
): { brief: RecordedDelegationBrief; effectiveGuidance: string | undefined } {
  const node = nodeOf(env, nodeUid);
  const nodeClass = node ? resolveNodeClass(node.primitive, node.overrides) : "agent";
  const isFunctional = Boolean(node && (["script", "source", "sink"].includes(node.primitive) || FUNCTIONAL_CLASSES.has(nodeClass)));
  const isReview = !isFunctional && Boolean(node && (node.primitive === "judge" || nodeClass === "verifier"));
  const priorRuns = [...s.effects.values()].filter(
    (e) => e.kind === "run" && e.orderId === current.order.id && e.request.stepId === step.id,
  );
  let priorMissDetail: string | undefined;
  for (const e of priorRuns) {
    const res = s.results.get(e.effectId);
    if (res && (res.state === "failed" || res.state === "unknown")) priorMissDetail = res.reason;
  }
  if (!priorMissDetail && (priorRuns.length > 0 || current.order.attempt > 1)) {
    priorMissDetail = latestReworkReason(s, current.order.id) ?? "Prior run for this step was reworked.";
  }
  const style: DelegationBriefStyle = priorRuns.length > 0 || current.order.attempt > 1
    ? "prior_miss"
    : current.steps.some((i) => i.status === "accepted" && "nodeUid" in i.assignee && i.assignee.nodeUid === nodeUid)
      ? "familiar"
      : "standard";
  const effectiveProvider = temporary?.provider ?? node?.overrides?.provider;
  const effectiveModel = temporary?.model ?? node?.overrides?.model;
  const modelSource: DelegationModelSource = temporary?.provider || temporary?.model
    ? "temporary_override"
    : node?.overrides?.provider || node?.overrides?.model
      ? "explicit"
      : "unknown";
  const done = step.needs
    .map((id) => current.steps.find((i) => i.id === id && i.status === "accepted"))
    .filter((i): i is G.Step => Boolean(i));
  const criteriaLines = current.order.criteria.map((c) => `${c.id}: ${c.text.trim()}`);
  const goal = step.expected.trim() || current.order.objective;
  const composed = composeDelegationBrief({
    targetKind: isFunctional ? "functional_node" : "worker",
    ownerNodeUid: nodeUid,
    style,
    goal,
    deliverables: [goal],
    permissionBoundary: [
      `mode:${target.mode}`,
      `policyRevision:${current.order.policyRevision}`,
      ...(node?.prefabId ? [`prefab:${node.prefabId}`] : []),
      ...(node?.overrides?.toolMode ? [`toolMode:${node.overrides.toolMode}`] : []),
      ...(node?.overrides?.cabinetMounts?.length ? [`readonlyCabinets:${node.overrides.cabinetMounts.join(",")}`] : []),
    ],
    evidenceRequirements: criteriaLines.length ? criteriaLines : ["Return verifiable output"],
    materialVersions: toMaterialVersions(s, refs),
    ...(done.length ? { completedContext: done.map((i) => `${i.id}: ${i.expected}`).join("; "), keyInputs: done.map((i) => i.expected) } : {}),
    ...(priorMissDetail ? { priorMissDetail } : {}),
    ...(isReview ? { isReview: true, ...(guidance ? { reviewClaim: guidance } : {}) } : !isFunctional && guidance ? { checkMethod: guidance } : {}),
    ...(isFunctional ? { ports: (node?.overrides?.ports as Record<string, unknown> | undefined) ?? {}, params: { mode: target.mode, ...(node?.overrides?.paramValues ?? {}) } } : {}),
    ...(effectiveProvider ? { effectiveProvider } : {}),
    ...(effectiveModel ? { effectiveModel } : {}),
    modelSource,
    modelIsExpectedOnly: true,
  });
  const baseText = composed.guidanceText ?? "";
  const effectiveGuidance = isFunctional
    ? guidance
    : guidance && !baseText.includes(guidance)
      ? `${baseText}\nCommander note: ${guidance}`
      : baseText || guidance;
  return { brief: toRecordedBrief(composed, isFunctional ? null : (effectiveGuidance ?? null)), effectiveGuidance };
}

export function buildEphemeralWorkerDelegation(
  s: Projection,
  current: G.OrderWrite,
  step: G.Step,
  worker: EphemeralWorkerRecord,
  refs: readonly G.TaskReference[],
  temporary: G.WorkerTuning | undefined,
  guidance: string | undefined,
): { brief: RecordedDelegationBrief; effectiveGuidance: string | undefined } {
  const priorRuns = [...s.effects.values()].filter(
    (e) => e.kind === "run" && e.orderId === current.order.id && e.request.stepId === step.id,
  );
  let priorMissDetail: string | undefined;
  for (const e of priorRuns) {
    const res = s.results.get(e.effectId);
    if (res && (res.state === "failed" || res.state === "unknown")) priorMissDetail = res.reason;
  }
  const style: DelegationBriefStyle = priorRuns.length > 0 || current.order.attempt > 1 ? "prior_miss" : "standard";
  const effectiveProvider = temporary?.provider ?? worker.provider;
  const effectiveModel = temporary?.model ?? worker.model;
  const modelSource: DelegationModelSource = temporary?.provider || temporary?.model
    ? "temporary_override"
    : worker.provider || worker.model
      ? "explicit"
      : "unknown";
  const done = step.needs
    .map((id) => current.steps.find((i) => i.id === id && i.status === "accepted"))
    .filter((i): i is G.Step => Boolean(i));
  const criteriaLines = current.order.criteria.map((c) => `${c.id}: ${c.text.trim()}`);
  const goal = step.expected.trim() || current.order.objective;
  const composed = composeDelegationBrief({
    targetKind: "worker",
    ownerNodeUid: worker.workerId,
    style,
    goal,
    deliverables: [goal],
    permissionBoundary: [
      "mode:run_single_node",
      "ephemeral:true",
      `prefab:${worker.prefabId}`,
      `policyRevision:${current.order.policyRevision}`,
      ...(worker.ownedPaths?.length ? [`ownedPaths:${worker.ownedPaths.join(",")}`] : []),
    ],
    evidenceRequirements: criteriaLines.length ? criteriaLines : ["Return verifiable output"],
    materialVersions: toMaterialVersions(s, refs),
    ...(done.length ? { completedContext: done.map((i) => `${i.id}: ${i.expected}`).join("; "), keyInputs: done.map((i) => i.expected) } : {}),
    ...(priorMissDetail ? { priorMissDetail } : {}),
    ...(guidance ? { checkMethod: guidance } : {}),
    ...(effectiveProvider ? { effectiveProvider } : {}),
    ...(effectiveModel ? { effectiveModel } : {}),
    modelSource,
    modelIsExpectedOnly: true,
  });
  const baseText = composed.guidanceText ?? "";
  const ownedNote = worker.ownedPaths?.length
    ? `Owned paths boundary (only modify these paths): ${worker.ownedPaths.join(", ")}`
    : undefined;
  const parts = [baseText, ownedNote, guidance && !baseText.includes(guidance) ? `Commander note: ${guidance}` : undefined].filter(Boolean);
  const effectiveGuidance = parts.join("\n") || guidance;
  return { brief: toRecordedBrief(composed, effectiveGuidance ?? null), effectiveGuidance };
}

export function isEphemeralStepAssignee(
  assignee: G.Step["assignee"],
): assignee is G.NodeKey & { kind: "worker"; incarnation: `ephemeral:${string}` } {
  return assignee.kind === "worker" && typeof assignee.incarnation === "string" && assignee.incarnation.startsWith("ephemeral:");
}

export function ephemeralPrefabFromAssignee(assignee: G.Step["assignee"]): string | undefined {
  if (!isEphemeralStepAssignee(assignee)) return undefined;
  return assignee.incarnation.slice("ephemeral:".length) || undefined;
}

const EPHEMERAL_SPEC_KEYS = ["prefabId", "label", "model", "provider", "ownedPaths", "workerId"] as const;

export function parseEphemeralStepSpec(raw: unknown): EphemeralStepSpec {
  if (!isRecord(raw)) throw new Error("target.ephemeral 必须是对象");
  const extra = unexpectedKey(raw, EPHEMERAL_SPEC_KEYS);
  if (extra !== undefined) throw new Error(`target.ephemeral 包含未支持字段：${extra}`);
  if (typeof raw.prefabId !== "string" || !raw.prefabId.trim()) {
    throw new Error("target.ephemeral.prefabId 必须是非空字符串");
  }
  if (typeof raw.label !== "string" || !raw.label.trim()) {
    throw new Error("target.ephemeral.label 必须是非空字符串");
  }
  const spec: EphemeralStepSpec = {
    prefabId: raw.prefabId.trim(),
    label: raw.label.trim(),
  };
  if (raw.model !== undefined) {
    if (typeof raw.model !== "string" || !raw.model.trim()) throw new Error("target.ephemeral.model 必须是非空字符串");
    spec.model = raw.model.trim();
  }
  if (raw.provider !== undefined) {
    if (typeof raw.provider !== "string" || !raw.provider.trim()) throw new Error("target.ephemeral.provider 必须是非空字符串");
    spec.provider = raw.provider.trim();
  }
  if (raw.workerId !== undefined) {
    if (typeof raw.workerId !== "string" || !raw.workerId.trim()) throw new Error("target.ephemeral.workerId 必须是非空字符串");
    spec.workerId = raw.workerId.trim();
  }
  if (raw.ownedPaths !== undefined) {
    if (!Array.isArray(raw.ownedPaths)) throw new Error("target.ephemeral.ownedPaths 必须是字符串数组");
    const paths: string[] = [];
    for (const item of raw.ownedPaths) {
      if (typeof item !== "string" || !item.trim() || /[\u0000-\u001f]/.test(item)) {
        throw new Error("target.ephemeral.ownedPaths 包含无效路径");
      }
      paths.push(item.trim().replace(/\\/g, "/"));
    }
    if (paths.length > 0) spec.ownedPaths = paths;
  }
  return spec;
}

export function assertAllowedEphemeralPrefab(
  env: TeamContext,
  orderId: string,
  prefabId: string,
): G.Capability {
  const caps = env.capabilities(orderId, "");
  const cap = caps.find((item) => item.prefabId === prefabId);
  if (!cap) {
    throw new Error(`临时工人预制件「${prefabId}」未获准用于本任务，请先确认生效策略允许的预制件`);
  }
  if (cap.access === "management" || prefabId === "builtin:commander") {
    throw new Error(`预制件「${prefabId}」属于管理/指挥官类型，不能作为临时工作节点派生`);
  }
  return cap;
}

export function defaultAllowedEphemeralPrefab(env: TeamContext, orderId: string): string {
  const workerCaps = env.capabilities(orderId, "").filter(
    (cap) => cap.access !== "management" && cap.prefabId !== "builtin:commander",
  );
  const preferred = workerCaps.find((c) => c.prefabId === "builtin:engineer")
    ?? workerCaps.find((c) => c.prefabId === "builtin:reader")
    ?? workerCaps[0];
  if (!preferred) {
    throw new Error("当前任务生效策略没有允许任何可用于临时工人的工作预制件");
  }
  return preferred.prefabId;
}

/**
 * Resolve `"any"` or `<prefabId>` (exact or short suffix like `"engineer"` -> `"builtin:engineer"`)
 * for a `"pool:<prefabId>"` / `"pool:any"` step assignment, enforcing fail-closed capability checks.
 */
export function resolvePoolPrefabId(
  env: TeamContext,
  orderId: string,
  rawPrefab: string,
): string | "any" {
  const trimmed = rawPrefab.trim();
  if (!trimmed || trimmed === "any" || trimmed === "*") return "any";
  const caps = env.capabilities(orderId, "");
  const exact = caps.find((c) => c.prefabId === trimmed);
  if (exact) {
    assertAllowedEphemeralPrefab(env, orderId, exact.prefabId);
    return exact.prefabId;
  }
  if (!trimmed.includes(":")) {
    const suffixMatches = caps.filter(
      (c) => c.prefabId.endsWith(`:${trimmed}`) && c.access !== "management" && c.prefabId !== "builtin:commander",
    );
    if (suffixMatches.length === 1) {
      return suffixMatches[0]!.prefabId;
    }
  }
  // Fail-closed: triggers standard capability error for unknown/unauthorized/commander prefab.
  assertAllowedEphemeralPrefab(env, orderId, trimmed);
  return trimmed;
}

/**
 * Resolve `"ephemeral"`, `"ephemeral:<prefabId|workerId|label>"`, `"pool:<prefabId>"`, or `"pool:any"`
 * step `assigneeRef`s in `updatePlan` into deterministic per-step safe worker assignees so `plan.ts`
 * frozen-step checks remain stable across subsequent plan updates without mutating `GraphTopologyDef`.
 */
export function resolveEphemeralPlanInput(
  env: TeamContext,
  current: G.OrderWrite,
  rawPlan: unknown,
  refs: Map<string, G.Step["assignee"]>,
): unknown {
  if (!isRecord(rawPlan) || !Array.isArray(rawPlan.steps)) return rawPlan;
  const activeWorkers = env.ephemeralWorkers?.(current.order.id) ?? [];
  const workerById = new Map(activeWorkers.map((w) => [w.workerId, w]));
  const prevSteps = new Map(current.steps.map((st) => [st.id, st]));

  let mutated = false;
  const mappedSteps = rawPlan.steps.map((entry) => {
    if (!isRecord(entry) || typeof entry.assigneeRef !== "string") return entry;
    const rawRef = entry.assigneeRef.trim();
    const stepId = typeof entry.id === "string" ? entry.id.trim() : "";
    const prev = stepId ? prevSteps.get(stepId) : undefined;

    // Scenario 3: pool:<prefabId> / pool:any dynamic load-balanced assignment.
    const pool = parsePoolRef(rawRef);
    if (pool) {
      const resolvedPrefab = resolvePoolPrefabId(env, current.order.id, pool.prefabId);
      let assignee: G.Step["assignee"];
      if (prev && prev.status !== "pending" && prev.status !== "ready") {
        // Already dispatched (static or ephemeral) — preserve concrete assignee so frozen-step checks pass.
        assignee = structuredClone(prev.assignee);
      } else if (prev && isPoolStepAssignee(prev.assignee) && prev.assignee.incarnation === `pool:${resolvedPrefab}`) {
        assignee = structuredClone(prev.assignee);
      } else {
        assignee = {
          ...env.domain,
          chamberPath: [],
          nodeUid: `pool:${stepId || "step"}`,
          incarnation: `pool:${resolvedPrefab}`,
          kind: "worker",
        };
      }
      const syntheticKey = `__pool_plan__:${stepId || resolvedPrefab}`;
      refs.set(syntheticKey, assignee);
      mutated = true;
      return { ...entry, assigneeRef: syntheticKey };
    }

    if (rawRef !== "ephemeral" && !rawRef.startsWith("ephemeral:")) {
      // Also allow referencing an already-spawned ephemeral worker directly by its workerId.
      const directWorker = workerById.get(rawRef);
      if (!directWorker) return entry;
      const key = `__eph_worker__:${directWorker.workerId}`;
      refs.set(key, {
        ...env.domain,
        chamberPath: [],
        nodeUid: directWorker.workerId,
        incarnation: `ephemeral:${directWorker.prefabId}`,
        kind: "worker",
      });
      mutated = true;
      return { ...entry, assigneeRef: key };
    }

    const suffix = rawRef === "ephemeral" ? "" : rawRef.slice("ephemeral:".length).trim();
    const spawned = suffix ? workerById.get(suffix) : undefined;

    let assignee: G.Step["assignee"];
    if (spawned) {
      assertAllowedEphemeralPrefab(env, current.order.id, spawned.prefabId);
      assignee = {
        ...env.domain,
        chamberPath: [],
        nodeUid: spawned.workerId,
        incarnation: `ephemeral:${spawned.prefabId}`,
        kind: "worker",
      };
    } else if (prev && isEphemeralStepAssignee(prev.assignee)) {
      const prevPrefab = ephemeralPrefabFromAssignee(prev.assignee);
      if (suffix && suffix.includes(":") && suffix !== prevPrefab) {
        assertAllowedEphemeralPrefab(env, current.order.id, suffix);
        assignee = {
          ...env.domain,
          chamberPath: [],
          nodeUid: prev.assignee.nodeUid,
          incarnation: `ephemeral:${suffix}`,
          kind: "worker",
        };
      } else {
        assignee = structuredClone(prev.assignee);
      }
    } else {
      let prefabId: string;
      if (!suffix) {
        prefabId = defaultAllowedEphemeralPrefab(env, current.order.id);
      } else if (suffix.includes(":")) {
        // Explicit prefabId (e.g. `builtin:engineer`) -> fail-closed against policy!
        assertAllowedEphemeralPrefab(env, current.order.id, suffix);
        prefabId = suffix;
      } else {
        // Friendly label sentinel (e.g. `ephemeral:math-coder`) -> use default allowed worker prefab.
        prefabId = defaultAllowedEphemeralPrefab(env, current.order.id);
      }
      const nodeUid = stepId
        ? ephemeralWorkerIdFor(current.order.id, stepId)
        : ephemeralWorkerIdFor(current.order.id, suffix || "worker");
      assignee = {
        ...env.domain,
        chamberPath: [],
        nodeUid,
        incarnation: `ephemeral:${prefabId}`,
        kind: "worker",
      };
    }

    const syntheticKey = `__eph_plan__:${stepId || suffix || "default"}`;
    refs.set(syntheticKey, assignee);
    mutated = true;
    return { ...entry, assigneeRef: syntheticKey };
  });

  return mutated ? { ...rawPlan, steps: mappedSteps } : rawPlan;
}
