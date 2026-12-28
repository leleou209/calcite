import assert from "node:assert/strict";
import { test } from "node:test";
import type { Governance as G } from "@calcite/contract";

// These negative fixtures are checked by tsc, never executed.
function rejectForgedInput(port: G.CommanderPort, ctx: G.ToolCall) {
  // @ts-expect-error A plan cannot set its own execution status.
  port.updatePlan(ctx, { goals: [{ id: "g", title: "g", status: "done" }], steps: [] });
  // @ts-expect-error A tool cannot start an arbitrary full graph.
  port.runStep(ctx, "p", { mode: "full", memberRef: "w" });
  // @ts-expect-error Only the host attests the contents of a proof.
  port.report(ctx, { final: true, summary: "ok", proofs: [{ criterionId: "c", ref: "a", digest: "fake" }] });
  // @ts-expect-error Decisions require an exact attempt, sequence and revision.
  port.review(ctx, { orderId: "o", reportId: "r" }, { kind: "accept" });
}

test("governance wire inputs round-trip without host state", () => {
  const plan: G.PlanInput = {
    goals: [{ id: "g", title: "Check result" }],
    steps: [{ id: "p", goalId: "g", expected: "proof", needs: [], assigneeRef: "w" }],
  };
  const review: Parameters<G.GovernanceRpc["governance.review"]>[0] = {
    rootGraphId: "g", branchId: "b", orderId: "o", attempt: 2, reportId: "r",
    reportSeq: 3, expectedRevision: 5, idempotencyKey: "k", decision: { kind: "accept" },
  };
  assert.deepEqual(JSON.parse(JSON.stringify({ plan, review })), { plan, review });
});
