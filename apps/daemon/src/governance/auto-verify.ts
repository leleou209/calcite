/**
 * Scenario 3 · Optional `autoVerify` Post-Step Verification & Auto-Rework Loop.
 *
 * Triggered in `host-recovery.ts` when a worker step completes and the owning commander node
 * has `commander.diffusionPolicy.autoVerify.enabled === true`.
 *
 * - Runs deterministic verification (`script-test`, matching `inspector` prefab via ephemeral
 *   executor, optional host hook, or structured output check).
 * - On PASS: auto-accepts the step and refreshes dependent steps; wakes Commander on milestone
 *   or when work awaits Commander decision.
 * - On REJECT: automatically schedules rework up to `maxAutoReworks` (capped by
 *   `DEFAULT_MAX_STEP_REWORKS`) with structured rejection feedback before waking Commander.
 * - On cap exhaustion: leaves step in `review` with `reworkEscalationHint` and wakes Commander.
 */
import { join } from "node:path";
import {
  canonicalJson,
  sha256Hex,
  type Governance as G,
  type SlotEntryRecord,
} from "@calcite/contract";
import { isBudgetedOrder, refreshSteps } from "./order.ts";
import { resolveCommanderDiffusionPolicy } from "./load-balancer.ts";
import {
  evaluateMechanicalChecks,
  extractVerificationEvidenceForRun,
  recordAutoVerifyVerdict,
  type UpstreamArtifactSeed,
} from "./mechanical-assurance.ts";
import {
  DEFAULT_MAX_STEP_REWORKS,
  type StepWithDelegationBrief,
} from "./host/port-delegation.ts";
import type {
  EphemeralManagedRun,
  HostRuntimeContext,
} from "./host/host-types.ts";

export interface AutoVerifyHookInput {
  domain: G.Domain;
  orderId: string;
  stepId: string;
  runId: string;
  verifierPrefabId: string;
  expected: string;
  criteria: G.Order["criteria"];
  output: Record<string, unknown>;
  reworkCount: number;
  maxAutoReworks: number;
}

export interface AutoVerifyHookResult {
  verdict: "PASS" | "REJECT";
  reason: string;
}

export type AutoVerifyOutcome =
  | { action: "skip" }
  | { action: "pass"; verifierPrefabId: string; reason: string }
  | {
      action: "rework";
      verifierPrefabId: string;
      reason: string;
      reworkCount: number;
      maxAutoReworks: number;
      nextActionId: string;
    }
  | {
      action: "escalate";
      verifierPrefabId: string;
      reason: string;
      reworkCount: number;
      maxAutoReworks: number;
    };

export function isAutoVerifyActionId(actionId: string): boolean {
  return actionId.startsWith("auto-verify/");
}

/** Parse structured verdict from verifier or artifact output. */
export function parseVerificationVerdict(
  output: Record<string, unknown> | undefined,
  status: "completed" | "failed",
  error?: string,
): AutoVerifyHookResult {
  if (status === "failed" || (typeof error === "string" && error.trim().length > 0)) {
    return {
      verdict: "REJECT",
      reason: error?.trim() || "Verification run failed.",
    };
  }
  const rec = output ?? {};
  const rawVerdict = typeof rec.verdict === "string" ? rec.verdict.trim().toUpperCase() : "";
  const rawReason = typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : "";
  if (rawVerdict === "PASS") {
    return { verdict: "PASS", reason: rawReason || "Verifier returned PASS." };
  }
  if (rawVerdict === "REJECT" || rawVerdict === "FAIL") {
    return { verdict: "REJECT", reason: rawReason || "Verifier returned REJECT." };
  }
  if (typeof rec.passed === "boolean") {
    return {
      verdict: rec.passed ? "PASS" : "REJECT",
      reason: rawReason || (rec.passed ? "Verification passed." : "Verification reported passed=false."),
    };
  }
  if (typeof rec.exitCode === "number") {
    return rec.exitCode === 0
      ? { verdict: "PASS", reason: rawReason || "Verification command exited 0." }
      : { verdict: "REJECT", reason: rawReason || `Verification command exited ${rec.exitCode}.` };
  }
  const content = typeof rec.content === "string" ? rec.content.trim() : "";
  if (!content) {
    return { verdict: "REJECT", reason: "Step produced empty output content." };
  }
  if (/(?:^|\n)\s*(?:VERDICT\s*[:=]\s*)?REJECT\b/i.test(content)) {
    return { verdict: "REJECT", reason: rawReason || content.slice(0, 240) };
  }
  return { verdict: "PASS", reason: rawReason || "Output verified." };
}

function resolveVerifierPrefabId(
  ctx: HostRuntimeContext,
  orderId: string,
  configured?: string,
): string {
  const policy = ctx.policyFor(orderId);
  const allowed = new Set(policy?.allowedPrefabIds ?? []);
  const requested = configured?.trim();
  if (requested) return requested;
  if (allowed.has("builtin:script-test") || ctx.prefabs.get("builtin:script-test")) {
    return "builtin:script-test";
  }
  if (allowed.has("builtin:inspector") || ctx.prefabs.get("builtin:inspector")) {
    return "builtin:inspector";
  }
  return "builtin:script-test";
}

export async function runAutoVerifyForCompletedStep(input: {
  ctx: HostRuntimeContext;
  effect: Extract<G.Effect, { kind: "run" }>;
  current: G.OrderWrite;
  step: G.Step;
  runId: string;
  entry: SlotEntryRecord;
}): Promise<AutoVerifyOutcome> {
  const { ctx, effect, current, step, runId, entry } = input;
  if (isAutoVerifyActionId(effect.effectId)) return { action: "skip" };

  let topology;
  try {
    topology = ctx.topology();
  } catch {
    return { action: "skip" };
  }
  const diffusion = resolveCommanderDiffusionPolicy(topology, ctx.prefabs, current.order.assignee);
  const autoVerify = diffusion?.autoVerify;
  if (!autoVerify?.enabled) return { action: "skip" };

  const verifierPrefabId = resolveVerifierPrefabId(ctx, current.order.id, autoVerify.prefabId);
  const maxAutoReworks = Math.max(
    0,
    Math.min(
      typeof autoVerify.maxAutoReworks === "number" && Number.isSafeInteger(autoVerify.maxAutoReworks)
        ? autoVerify.maxAutoReworks
        : 2,
      DEFAULT_MAX_STEP_REWORKS,
    ),
  );
  const meta = step as StepWithDelegationBrief;
  const currentReworkCount =
    typeof meta.reworkCount === "number" && Number.isSafeInteger(meta.reworkCount) && meta.reworkCount >= 0
      ? meta.reworkCount
      : 0;

  let verdict: AutoVerifyHookResult;
  if (ctx.workspace.autoVerifyStep) {
    try {
      verdict = await ctx.workspace.autoVerifyStep({
        domain: ctx.domain,
        orderId: current.order.id,
        stepId: step.id,
        runId,
        verifierPrefabId,
        expected: step.expected,
        criteria: current.order.criteria,
        output: (entry.output ?? {}) as unknown as Record<string, unknown>,
        reworkCount: currentReworkCount,
        maxAutoReworks,
      });
    } catch (err) {
      verdict = {
        verdict: "REJECT",
        reason: `Auto-verify hook failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else if (ctx.workspace.executeEphemeralStep && ctx.ephemeralPool) {
    const policy = ctx.policyFor(current.order.id);
    const allowedPrefabIds = new Set(policy?.allowedPrefabIds ?? []);
    allowedPrefabIds.add(verifierPrefabId);
    const verifyWorkerId = `av_${sha256Hex(canonicalJson([current.order.id, step.id, runId])).slice(0, 12)}`;
    const verifyRunId = `auto-verify/${runId}`;
    const outputText = typeof entry.output?.content === "string"
      ? entry.output.content.slice(0, 4000)
      : canonicalJson(entry.output ?? {}).slice(0, 4000);
    const criteriaLines = current.order.criteria.map((c) => `- ${c.id}: ${c.text}`).join("\n");
    const goal = [
      `Verify step '${step.id}' output (runId=${runId}).`,
      `Expected deliverable: ${step.expected}`,
      criteriaLines ? `Order criteria:\n${criteriaLines}` : "",
      `Produced output:\n${outputText}`,
      "Respond with structured verdict PASS or REJECT and concise reason.",
    ].filter(Boolean).join("\n\n");
    try {
      const upstreamArtifacts: UpstreamArtifactSeed[] = [];
      const seenPaths = new Set<string>();
      for (const ar of entry.artifactRefs ?? []) {
        if (seenPaths.has(ar.path)) continue;
        seenPaths.add(ar.path);
        upstreamArtifacts.push({
          path: ar.path,
          version: ar.version,
          producerNodeUid: ar.producerNodeUid,
          writtenAt: entry.timestamp,
        });
      }
      const lease = ctx.workspace.worktreePool?.getLease(runId);
      for (const f of lease?.filesChanged ?? []) {
        if (seenPaths.has(f)) continue;
        seenPaths.add(f);
        upstreamArtifacts.push({
          path: f,
          version: 1,
          producerNodeUid: entry.nodeUid,
          writtenAt: entry.timestamp,
        });
      }
      const execRes = await ctx.workspace.executeEphemeralStep({
        domain: ctx.domain,
        orderId: current.order.id,
        stepId: step.id,
        attempt: current.order.attempt,
        actionId: `auto-verify/${effect.effectId}`,
        runId: verifyRunId,
        workerId: verifyWorkerId,
        spec: {
          prefabId: verifierPrefabId,
          label: `auto-verify:${step.id}`,
          workerId: verifyWorkerId,
        },
        goal,
        writable: false,
        upstreamRunIds: lease ? [runId] : [],
        ...(upstreamArtifacts.length > 0 ? { upstreamArtifacts } : {}),
        ...(ctx.workspace.worktreePool ? { worktreePool: ctx.workspace.worktreePool } : {}),
        ephemeralPool: ctx.ephemeralPool,
        allowedPrefabIds,
      });
      verdict = parseVerificationVerdict(execRes.output, execRes.status, execRes.error);
    } catch (err) {
      verdict = {
        verdict: "REJECT",
        reason: `Auto-verify executor error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else {
    const entryError =
      typeof (entry as { error?: unknown }).error === "string"
        ? (entry as { error?: string }).error
        : typeof entry.output?.error === "string"
          ? entry.output.error
          : undefined;
    verdict = parseVerificationVerdict(
      (entry.output ?? {}) as unknown as Record<string, unknown>,
      entry.status === "completed" ? "completed" : "failed",
      entryError,
    );
  }

  // GV-2: Mechanical check gate — never auto-accept a step whose real diff/exitCode contradicts its claims.
  if (verdict.verdict === "PASS") {
    const runDir = join(ctx.workspace.workspaceDir, ".calcite", "graphs", ctx.graphId, "runs", runId);
    const verificationEvidence = extractVerificationEvidenceForRun({
      runId,
      entry,
      ...(ctx.workspace.worktreePool ? { worktreePool: ctx.workspace.worktreePool } : {}),
      runDir,
    });
    if (verificationEvidence) {
      const content = typeof entry.output?.content === "string" ? entry.output.content : "";
      const mech = evaluateMechanicalChecks({ verificationEvidence, content });
      if (mech.status === "fail") {
        verdict = {
          verdict: "REJECT",
          reason: `Mechanical verification failed: ${mech.warnings.join("; ")}`,
        };
      }
    }
  }

  recordAutoVerifyVerdict(runId, {
    verdict: verdict.verdict,
    verifierPrefabId,
    reason: verdict.reason,
    at: ctx.now(),
  });

  if (verdict.verdict === "PASS") {
    return {
      action: "pass",
      verifierPrefabId,
      reason: verdict.reason,
    };
  }

  if (currentReworkCount < maxAutoReworks) {
    // Budgeted orders require explicit budget reservation via commander turn; escalate if budgeted.
    const snap = ctx.store.snapshot();
    if (isBudgetedOrder(current.order) && snap.ledger.accounts.has(current.order.id)) {
      return {
        action: "escalate",
        verifierPrefabId,
        reason: `${verdict.reason} (budgeted order requires commander rework approval)`,
        reworkCount: currentReworkCount,
        maxAutoReworks,
      };
    }
    const nextCount = currentReworkCount + 1;
    return {
      action: "rework",
      verifierPrefabId,
      reason: verdict.reason,
      reworkCount: nextCount,
      maxAutoReworks,
      nextActionId: `auto-rework/${current.order.id}/${step.id}/${nextCount}/${sha256Hex(canonicalJson([effect.effectId, runId])).slice(0, 10)}`,
    };
  }

  return {
    action: "escalate",
    verifierPrefabId,
    reason: verdict.reason,
    reworkCount: currentReworkCount,
    maxAutoReworks,
  };
}

/**
 * Apply an `AutoVerifyOutcome` directly onto the pending reconcile commit batch `c` and `next` order write.
 * Returns `true` when the outcome was handled (pass / rework / escalate), `false` when skipped.
 */
export function applyAutoVerifyOutcome(input: {
  ctx: HostRuntimeContext;
  outcome: AutoVerifyOutcome;
  effect: Extract<G.Effect, { kind: "run" }>;
  next: G.OrderWrite;
  target: G.Step;
  c: G.Change;
  runId: string;
  digest: string;
  id: string;
}): { handled: boolean; suppressRunEndedMail: boolean; invalidateNodeUid?: string; invalidateReason?: string } {
  const { ctx, outcome, effect, next, target, c, runId, digest, id } = input;
  if (outcome.action === "skip") {
    return { handled: false, suppressRunEndedMail: false };
  }

  const meta = target as StepWithDelegationBrief;
  const emitEvent = (tool: string, ok: boolean, error?: string) => {
    ctx.workspace.onTurnEvent?.({
      domain: ctx.domain,
      orderId: next.order.id,
      attempt: next.order.attempt,
      lease: 0,
      actor: next.order.assignee,
      at: ctx.now(),
      type: "tool",
      tool,
      ok,
      durationMs: 0,
      wrote: true,
      actionId: id,
      ...(error ? { error: error.slice(0, 200) } : {}),
    });
  };

  if (outcome.action === "pass") {
    target.execution = { kind: "run", runId, actionId: effect.effectId };
    target.status = "accepted";
    delete meta.reworkEscalationHint;
    refreshSteps(next);
    c.results.push({ effectId: effect.effectId, state: "committed", ref: runId, digest });
    const hasRunningSiblings = next.steps.some((st) => st.status === "running");
    const needsCommander =
      next.steps.some((st) => st.status === "ready" || st.status === "review" || st.status === "blocked") ||
      !hasRunningSiblings;
    if (needsCommander && next.order.hold === "waiting") {
      delete next.order.hold;
      delete next.wait;
    }
    emitEvent("auto-verify-pass", true);
    return { handled: true, suppressRunEndedMail: !needsCommander };
  }

  if (outcome.action === "rework") {
    c.results.push({ effectId: effect.effectId, state: "committed", ref: runId, digest });
    meta.reworkCount = outcome.reworkCount;
    target.status = "running";
    delete target.execution;
    target.graphRevision = ctx.revision();

    const prevReq = effect.request as EphemeralManagedRun;
    const feedback = `[AutoVerify REJECT #${outcome.reworkCount}/${outcome.maxAutoReworks} via ${outcome.verifierPrefabId}]: ${outcome.reason}`;
    const baseGuidance = prevReq.guidance?.trim();
    const combinedGuidance = baseGuidance ? `${baseGuidance}\n${feedback}` : feedback;

    const reworkReq: EphemeralManagedRun = {
      ...prevReq,
      actionId: outcome.nextActionId,
      expected: target.graphRevision,
      policyRevision: next.order.policyRevision,
      guidance: combinedGuidance,
      ...(prevReq.ephemeral ? { ephemeral: { ...prevReq.ephemeral } } : {}),
    };
    c.effects.push({
      kind: "run",
      effectId: outcome.nextActionId,
      orderId: next.order.id,
      attempt: next.order.attempt,
      request: reworkReq,
    });
    // Keep commander parked while automatic rework runs.
    next.order.hold = "waiting";
    next.wait = { stepIds: [target.id], untilMs: ctx.now() + 60_000 };
    emitEvent("auto-verify-rework", true, outcome.reason);
    return {
      handled: true,
      suppressRunEndedMail: true,
      invalidateNodeUid: prevReq.target.nodeUid,
      invalidateReason: feedback,
    };
  }

  // outcome.action === "escalate"
  target.execution = { kind: "run", runId, actionId: effect.effectId };
  target.status = "review";
  meta.reworkCount = outcome.reworkCount;
  meta.reworkEscalationHint = {
    kind: "support",
    stepId: target.id,
    reworkCount: outcome.reworkCount,
    maxStepReworks: outcome.maxAutoReworks,
    lastRunId: runId,
    lastReason: outcome.reason,
    message: `Auto-verify (${outcome.verifierPrefabId}) rejected step ${target.id} after ${outcome.reworkCount}/${outcome.maxAutoReworks} auto-reworks: ${outcome.reason}`,
  };
  c.results.push({ effectId: effect.effectId, state: "committed", ref: runId, digest });
  if (next.order.hold === "waiting") {
    delete next.order.hold;
    delete next.wait;
  }
  emitEvent("auto-verify-escalate", false, outcome.reason);
  return { handled: true, suppressRunEndedMail: false };
}
