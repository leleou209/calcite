import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  evaluatePrearrangedDispatches,
  type PrearrangedDispatch,
} from "../../../apps/daemon/src/governance/prearranged-plan.ts";
import {
  composeDelegationBrief,
  projectTaskDelegationAudit,
  type DelegationBriefStyle,
} from "../../../apps/daemon/src/governance/delegation-brief.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

function lineCount(filePath: string): number {
  return readFileSync(filePath, "utf8").split(/\r?\n/).length;
}

// ── F-05 Pre-Arranged Plan Guard ──

test("F-05: unlocks explicitly approved arrangement once dependencies complete", () => {
  const approved: PrearrangedDispatch = {
    id: "arr-d",
    stepId: "step-d",
    targetRef: "worker:integrator",
    needsStepIds: ["step-a", "step-b", "step-c"],
    approvedBy: "commander:root",
    approvedAt: "2026-12-19T12:00:00Z",
    planRevision: 2,
    currentPlanRevision: 2,
    attemptId: 1,
    permissionDigest: "perm-v1",
    goalDigest: "goal-v1",
    params: { mode: "run_single_node" },
  };
  // Normal completion events advance orderRevision from 2 -> 6; still valid!
  const partial = evaluatePrearrangedDispatches({
    orderRevision: 6,
    activeAttemptId: 1,
    approvedArrangements: [approved],
    completedStepIds: ["step-a", "step-b"],
    permissionDigest: "perm-v1",
    currentGoalDigest: "goal-v1",
  });
  assert.equal(partial.unlocked.length, 0);
  assert.equal(partial.waiting.length, 1);
  assert.deepEqual(partial.waiting[0].missingStepIds, ["step-c"]);
  assert.equal(partial.canPreSignReports, false);

  const ready = evaluatePrearrangedDispatches({
    orderRevision: 7,
    activeAttemptId: 1,
    approvedArrangements: [approved],
    completedStepIds: ["step-a", "step-b", "step-c"],
    permissionDigest: "perm-v1",
    currentGoalDigest: "goal-v1",
  });
  assert.equal(ready.unlocked.length, 1);
  assert.equal(ready.unlocked[0].stepId, "step-d");
  assert.equal(ready.unlocked[0].preSignReport, false);
  assert.equal(ready.invalidatedIds.length, 0);
});

test("F-05: blocks missing approval and never treats plain plan text or graph edges as authorization", () => {
  const result = evaluatePrearrangedDispatches({
    orderRevision: 3,
    activeAttemptId: 1,
    approvedArrangements: [
      {
        id: "arr-unapproved",
        stepId: "step-x",
        targetRef: "worker:x",
        needsStepIds: [],
        planRevision: 1,
        attemptId: 1,
        permissionDigest: "perm-v1",
      },
    ],
    completedStepIds: [],
    permissionDigest: "perm-v1",
    plainPlanTexts: ["After A, automatically run B and accept the report."],
    graphEdges: [{ from: "step-a", to: "step-b" }],
  });
  assert.equal(result.unlocked.length, 0);
  assert.equal(result.waiting.length, 0);
  assert.equal(result.blocked.length, 1);
  assert.equal(result.blocked[0].reason, "missing_approval");
  assert.equal(result.ignoredNonAuthorizationsCount, 2);
  assert.equal(result.canPreSignReports, false);
});

test("F-05: invalidates stale arrangements on cancellation, rework attempt bump, goal change, or permission drift", () => {
  const base: PrearrangedDispatch = {
    id: "arr-1",
    stepId: "step-d",
    targetRef: "worker:d",
    needsStepIds: ["step-a"],
    approvedBy: "assistant:thread-1",
    approvedAt: 1700000000000,
    planRevision: 2,
    attemptId: 1,
    permissionDigest: "perm-v1",
    goalDigest: "goal-v1",
  };

  const cancelled = evaluatePrearrangedDispatches({
    orderRevision: 3,
    activeAttemptId: 1,
    approvedArrangements: [base],
    completedStepIds: ["step-a"],
    cancelledOrSuperseded: true,
    permissionDigest: "perm-v1",
    currentGoalDigest: "goal-v1",
  });
  assert.equal(cancelled.blocked[0].reason, "order_cancelled_or_superseded");
  assert.deepEqual(cancelled.invalidatedIds, ["arr-1"]);

  const rework = evaluatePrearrangedDispatches({
    orderRevision: 4,
    activeAttemptId: 2,
    approvedArrangements: [base],
    completedStepIds: ["step-a"],
    permissionDigest: "perm-v1",
    currentGoalDigest: "goal-v1",
  });
  assert.equal(rework.blocked[0].reason, "attempt_mismatch");
  assert.deepEqual(rework.invalidatedIds, ["arr-1"]);

  const drift = evaluatePrearrangedDispatches({
    orderRevision: 4,
    activeAttemptId: 1,
    approvedArrangements: [base],
    completedStepIds: ["step-a"],
    permissionDigest: "perm-v2",
    currentGoalDigest: "goal-v1",
  });
  assert.equal(drift.blocked[0].reason, "permission_drift");
  assert.deepEqual(drift.invalidatedIds, ["arr-1"]);

  const goalChanged = evaluatePrearrangedDispatches({
    orderRevision: 4,
    activeAttemptId: 1,
    approvedArrangements: [base],
    completedStepIds: ["step-a"],
    permissionDigest: "perm-v1",
    currentGoalDigest: "goal-v2",
  });
  assert.equal(goalChanged.blocked[0].reason, "goal_changed");
  assert.deepEqual(goalChanged.invalidatedIds, ["arr-1"]);

  const planStale = evaluatePrearrangedDispatches({
    orderRevision: 4,
    activeAttemptId: 1,
    approvedArrangements: [{ ...base, currentPlanRevision: 3 }],
    completedStepIds: ["step-a"],
    permissionDigest: "perm-v1",
    currentGoalDigest: "goal-v1",
  });
  assert.equal(planStale.blocked[0].reason, "plan_revision_stale");
  assert.deepEqual(planStale.invalidatedIds, ["arr-1"]);
});

test("F-05: forbids pre-signing future reports", () => {
  const result = evaluatePrearrangedDispatches({
    orderRevision: 3,
    activeAttemptId: 1,
    approvedArrangements: [
      {
        id: "arr-presign",
        stepId: "step-final",
        targetRef: "worker:writer",
        needsStepIds: [],
        approvedBy: "commander:root",
        approvedAt: "2026-12-19T12:00:00Z",
        planRevision: 1,
        attemptId: 1,
        permissionDigest: "perm-v1",
        preSignReport: true,
      },
    ],
    completedStepIds: [],
    permissionDigest: "perm-v1",
  });
  assert.equal(result.unlocked.length, 0);
  assert.equal(result.blocked[0].reason, "pre_sign_forbidden");
  assert.deepEqual(result.invalidatedIds, ["arr-presign"]);
  assert.equal(result.canPreSignReports, false);
});

// ── U13#delegation-model Adaptive Delegation Briefs ──

test("U13#delegation-model: identical core contract across all 3 situational styles, zero member tier labels", () => {
  const baseInput = {
    ownerNodeUid: "n_worker_1",
    goal: "Reconcile V8 channel refunds against signed quarterly total.",
    deliverables: ["Variance summary", "Reproducible calculation notes", "Unverified items list"],
    permissionBoundary: ["read-only workspace", "no edits to source files"],
    evidenceRequirements: ["Cite exact V8 row counts", "Show subtotal reconciliation"],
    materialVersions: [
      { ref: "fileId://v8-channels", version: "rev-3", source: "vault" as const, purpose: "Channel detail" },
      { ref: "report-q4-signed", version: "seq-2", source: "work" as const, purpose: "Quarterly total" },
    ],
    completedContext: "Q4 quarterly total has been signed off.",
    keyInputs: ["V8 channel refund ledger"],
    commonPitfalls: ["Empty channel rows may be omitted if not grouped separately."],
    checkMethod: "Group by channel including null/empty before comparing against quarterly total.",
    priorMissDetail: "Prior attempt skipped empty-channel rows.",
    stepOrder: ["Align quarter and refund basis", "List null-channel rows separately", "Compare grand total"],
    escalationFacts: "Show row IDs with missing channel and total impact.",
  };

  const styles: DelegationBriefStyle[] = ["familiar", "standard", "prior_miss"];
  const workerBriefs = styles.map((style) =>
    composeDelegationBrief({ ...baseInput, targetKind: "worker", style }),
  );
  const commanderBriefs = styles.map((style) =>
    composeDelegationBrief({ ...baseInput, targetKind: "commander", style }),
  );

  // Default style is "standard" when omitted.
  const defaultBrief = composeDelegationBrief({ ...baseInput, targetKind: "worker" });
  assert.equal(defaultBrief.style, "standard");

  for (const group of [workerBriefs, commanderBriefs]) {
    for (const brief of group) {
      assert.deepEqual(brief.coreContract, workerBriefs[0].coreContract);
      assert.equal(brief.conclusionPreFilled, false);
      const serialized = JSON.stringify(brief);
      assert.doesNotMatch(serialized, /"tier"|"rating"|"grade"|"rank"|"memberLevel"|"capabilityTier"/i);
      assert.doesNotMatch(brief.guidanceText ?? "", /\b(tier|rating|grade|junior|senior)\s*[:=]/i);
    }
  }
  // Prior-miss brief specifically addresses the noted gap while familiar stays concise.
  assert.ok((workerBriefs[2].guidanceText ?? "").includes("Specific gap from prior attempt"));
  assert.ok((workerBriefs[0].guidanceText ?? "").length < (workerBriefs[2].guidanceText ?? "").length);
});

test("U13#delegation-model: temporary model swap preserves provenance and marks expected-only honestly", () => {
  const swapped = composeDelegationBrief({
    targetKind: "worker",
    ownerNodeUid: "n_worker_swap",
    style: "standard",
    goal: "Audit API compatibility.",
    deliverables: ["Compatibility matrix"],
    permissionBoundary: ["read-only"],
    evidenceRequirements: ["Cite endpoint lines"],
    materialVersions: [{ ref: "src/api.ts", version: "sha256:abc", source: "resource" }],
    effectiveProvider: "openai",
    effectiveModel: "gpt-5-mini",
    modelSource: "temporary_override",
    modelIsExpectedOnly: true,
  });
  assert.deepEqual(swapped.modelProvenance, {
    effectiveProvider: "openai",
    effectiveModel: "gpt-5-mini",
    modelSource: "temporary_override",
    isExpectedOnly: true,
  });

  const audit = projectTaskDelegationAudit({
    ownerNodeUid: "n_worker_swap",
    effectiveProvider: swapped.modelProvenance.effectiveProvider,
    effectiveModel: swapped.modelProvenance.effectiveModel,
    modelSource: swapped.modelProvenance.modelSource,
    modelIsExpectedOnly: swapped.modelProvenance.isExpectedOnly,
    originalBriefText: swapped.guidanceText,
    materialVersions: swapped.coreContract.materialVersions,
    reviewOutcome: "rework",
    reworkReason: "Missing endpoint line citations for DELETE /orders/:id",
  });
  assert.equal(audit.ownerNodeUid, "n_worker_swap");
  assert.equal(audit.effectiveProvider, "openai");
  assert.equal(audit.effectiveModel, "gpt-5-mini");
  assert.equal(audit.modelSource, "temporary_override");
  assert.equal(audit.modelIsExpectedOnly, true);
  assert.ok(audit.originalBriefText?.includes("Audit API compatibility."));
  assert.equal(audit.reviewOutcome, "rework");
  assert.equal(audit.reworkReason, "Missing endpoint line citations for DELETE /orders/:id");
});

test("U13#delegation-model: review brief never pre-fills conclusion; functional node receives zero persona", () => {
  const reviewBrief = composeDelegationBrief({
    targetKind: "worker",
    ownerNodeUid: "n_reviewer",
    style: "standard",
    goal: "Verify missing config claim.",
    deliverables: ["Verification report"],
    permissionBoundary: ["read-only"],
    evidenceRequirements: ["Cite observed snapshot"],
    materialVersions: [{ ref: "fileId://snapshot", version: "rev-2", source: "vault" }],
    isReview: true,
    reviewClaim: "Config file does not exist.",
    suggestedConclusion: "APPROVE - claim is definitely true",
  });
  assert.equal(reviewBrief.isReview, true);
  assert.equal(reviewBrief.conclusionPreFilled, false);
  assert.doesNotMatch(reviewBrief.guidanceText ?? "", /APPROVE - claim is definitely true/);
  assert.match(reviewBrief.guidanceText ?? "", /No conclusion is pre-filled/);

  const funcNode = composeDelegationBrief({
    targetKind: "functional_node",
    ownerNodeUid: "n_transform",
    style: "prior_miss",
    goal: "Normalize CSV to JSON.",
    deliverables: ["Normalized rows"],
    permissionBoundary: ["pure transform"],
    evidenceRequirements: ["Schema valid"],
    materialVersions: [{ ref: "input.csv", version: "v1" }],
    ports: { in: "csv", out: "json" },
    params: { delimiter: "," },
  });
  assert.equal(funcNode.targetKind, "functional_node");
  assert.equal(funcNode.persona, undefined);
  assert.equal(funcNode.guidanceText, undefined);
  assert.equal(funcNode.style, undefined);
  assert.deepEqual(funcNode.functionalPayload, {
    ports: { in: "csv", out: "json" },
    params: { delimiter: "," },
  });
});

// ── [AG-06] Backend line-count gate ──

test("[AG-06] U13 backend facades and extracted modules are all <= 1,200 lines", () => {
  const filesToCheck = [
    path.join(REPO_ROOT, "apps/daemon/src/governance/host.ts"),
    path.join(REPO_ROOT, "apps/daemon/src/governance/prearranged-plan.ts"),
    path.join(REPO_ROOT, "apps/daemon/src/governance/delegation-brief.ts"),
    path.join(REPO_ROOT, "packages/copilot/src/governance-tools.ts"),
    path.join(REPO_ROOT, "packages/node-agent/src/governance-tools.ts"),
    ...collectTsFiles(path.join(REPO_ROOT, "apps/daemon/src/governance/host")),
    ...collectTsFiles(path.join(REPO_ROOT, "packages/copilot/src/governance")),
    ...collectTsFiles(path.join(REPO_ROOT, "packages/node-agent/src/governance")),
  ];

  const violations: string[] = [];
  for (const file of filesToCheck) {
    const count = lineCount(file);
    if (count > 1200) {
      violations.push(`${path.relative(REPO_ROOT, file)}: ${count} lines (> 1200)`);
    }
  }
  assert.deepEqual(violations, [], `AG-06 backend line limit exceeded:\n${violations.join("\n")}`);
});
