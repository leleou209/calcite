/**
 * Protocol Friction, Unified Batch Schemas, Peer boardPost, Ephemeral Workers & Operational Playbook tests
 * for `@calcite/node-agent/governance`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Governance as G } from "@calcite/contract";
import { buildCommanderGovernancePrompt } from "../authority-skills.ts";
import {
  COMMANDER_BATCH_RECIPES,
  COMMANDER_OPERATIONAL_PLAYBOOK,
  createGovernanceTools,
  renderCommanderPlaybook,
} from "./index.ts";
import { parseBatchActions } from "./batch.ts";
import { snapshotPlan } from "./snapshot.ts";

const domain: G.Domain = { rootGraphId: "g-proto", branchId: "main" };
const actor: G.Endpoint = {
  ...domain,
  kind: "commander",
  chamberPath: [],
  nodeUid: "C-01",
  incarnation: "inc-C-01",
};
const baseCtx: G.TurnContext = { actor, orderId: "ord-root", attempt: 1, lease: 4, revision: 2 };

class RecordingPort implements G.CommanderPort, G.CommanderPortExtensions {
  readonly calls: Array<{ method: string; ctx: G.TurnContext; args: unknown[] }> = [];
  readonly boardPosts: Array<{ ctx: G.ToolCall; input: G.BoardPostInput }> = [];

  private receipt(ctx: G.ToolCall): G.Receipt {
    return {
      actionId: ctx.actionId,
      orderId: ctx.orderId,
      revision: ctx.revision + 1,
      outcome: "applied",
      ref: `ref-${ctx.actionId}`,
    };
  }

  async inspectScope(ctx: G.TurnContext): Promise<readonly G.Member[]> {
    this.calls.push({ method: "inspectScope", ctx, args: [] });
    return [
      {
        key: { ...domain, chamberPath: [], nodeUid: "w-1" },
        memberRef: "m-w-1",
        incarnation: "inc-w-1",
        active: true,
      },
    ];
  }
  async listCapabilities(ctx: G.TurnContext, query: string): Promise<G.Capability[]> {
    this.calls.push({ method: "listCapabilities", ctx, args: [query] });
    return [];
  }
  async updatePlan(ctx: G.ToolCall, input: G.PlanUpdate): Promise<G.Receipt> {
    this.calls.push({ method: "updatePlan", ctx, args: [input] });
    return this.receipt(ctx);
  }
  async organizeScope(ctx: G.ToolCall, intents: G.Intent[]): Promise<G.Receipt> {
    this.calls.push({ method: "organizeScope", ctx, args: [intents] });
    return this.receipt(ctx);
  }
  async issueOrder(
    ctx: G.ToolCall,
    stepId: string,
    objective: string,
    criteria: G.Order["criteria"],
    limits: G.Limits,
    references?: G.TaskReference[],
  ): Promise<G.Receipt> {
    this.calls.push({ method: "issueOrder", ctx, args: [stepId, objective, criteria, limits, references] });
    return this.receipt(ctx);
  }
  async runStep(ctx: G.ToolCall, stepId: string, target: G.StepTarget): Promise<G.Receipt> {
    this.calls.push({ method: "runStep", ctx, args: [stepId, target] });
    return this.receipt(ctx);
  }
  async report(ctx: G.ToolCall, submission: G.ReportInput): Promise<G.Receipt> {
    this.calls.push({ method: "report", ctx, args: [submission] });
    return this.receipt(ctx);
  }
  async review(ctx: G.ToolCall, target: G.ReviewTarget, decision: G.Decision): Promise<G.Receipt> {
    this.calls.push({ method: "review", ctx, args: [target, decision] });
    return this.receipt(ctx);
  }
  async reviewStep(ctx: G.ToolCall, stepId: string, runId: string, decision: G.Decision): Promise<G.Receipt> {
    this.calls.push({ method: "reviewStep", ctx, args: [stepId, runId, decision] });
    return this.receipt(ctx);
  }
  async requestSupport(ctx: G.ToolCall, request: G.RequestInput): Promise<G.Receipt> {
    this.calls.push({ method: "requestSupport", ctx, args: [request] });
    return this.receipt(ctx);
  }
  async resolveRequest(ctx: G.ToolCall, resolution: G.Resolution): Promise<G.Receipt> {
    this.calls.push({ method: "resolveRequest", ctx, args: [resolution] });
    return this.receipt(ctx);
  }
  async wait(ctx: G.ToolCall, stepIds: string[], untilMs: number): Promise<G.Receipt> {
    this.calls.push({ method: "wait", ctx, args: [stepIds, untilMs] });
    return this.receipt(ctx);
  }
  async postBoardMessage(ctx: G.ToolCall, input: G.BoardPostInput): Promise<G.BoardPostResult> {
    this.boardPosts.push({ ctx, input });
    return { message: { id: "bm-1", body: input.body }, wokenOrderIds: ["ord-sibling"], seq: 1 };
  }
}

function makeOrder(id: string, rev: number, attempt = 1): G.Order {
  return {
    id,
    issuer: actor,
    assignee: actor,
    attempt,
    revision: rev,
    mode: "bounded",
    policyRevision: 1,
    objective: "Build feature",
    criteria: [{ id: "c1", text: "Tests pass" }],
    limits: { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 4, maxAttempts: 2, maxIdleTurns: 6 },
    status: "running",
  };
}

test("governance_dispatch_batch exposes typed discriminated union schema with 7 variants and zero Record<string, unknown>", () => {
  const port = new RecordingPort();
  const toolset = createGovernanceTools({
    port,
    ctx: baseCtx,
    inbox: ["m1"],
    snapshot: { order: makeOrder("ord-root", 2), goals: [], steps: [] },
  });
  const batchTool = toolset.tools.find((t) => t.name === "governance_dispatch_batch");
  assert.ok(batchTool, "governance_dispatch_batch must be mounted");
  const schema = batchTool.parameters as {
    properties: {
      actions: {
        minItems?: number;
        maxItems?: number;
        items: { anyOf?: Array<{ properties?: { action?: unknown; args?: Record<string, unknown> } }> };
      };
    };
  };
  assert.equal(schema.properties.actions.minItems, 1);
  assert.equal(schema.properties.actions.maxItems, 10, "default batch size must be 10");
  const variants = schema.properties.actions.items.anyOf ?? [];
  assert.equal(variants.length, 7, "discriminated union must cover all 7 batch action families");
  for (const variant of variants) {
    const argsSchema = variant.properties?.args;
    assert.ok(argsSchema, "each variant must carry typed args schema");
    assert.notEqual(
      argsSchema.additionalProperties,
      true,
      "args must not degrade to open Record<string, unknown>",
    );
  }
});

test("unified action aliases, omitted needs=[], whitespace trimming, and ephemeral runStep work in one batch", async () => {
  const port = new RecordingPort();
  const child = makeOrder("ord-child", 5, 2);
  const childReport: G.Report = {
    id: "rep-child-1",
    orderId: "ord-child",
    attempt: 2,
    seq: 3,
    basedOnRevision: 5,
    final: true,
    summary: "done",
    proofs: [],
  };
  const pendingReq: G.RequestRecord = {
    id: "req-1",
    orderId: "ord-child",
    attempt: 2,
    revision: 4,
    requester: actor,
    recipient: actor,
    digest: "sha256-live-digest",
    state: "pending",
    input: { kind: "support", reason: "confirm", question: "proceed?" },
  };
  const toolset = createGovernanceTools({
    port,
    ctx: baseCtx,
    inbox: ["m1"],
    snapshot: { order: makeOrder("ord-root", 2), goals: [], steps: [] },
    children: [child],
    reports: [childReport],
    requests: [pendingReq],
  });
  const batchTool = toolset.tools.find((t) => t.name === "governance_dispatch_batch")!;

  const res = await batchTool.execute("call-batch", {
    actions: [
      {
        action: "plan",
        args: {
          goals: [{ id: " g1 ", title: " Ship parallel modules " }],
          steps: [
            // needs omitted intentionally -> defaults to []
            { id: " s_math ", goalId: " g1 ", expected: "Implement math", assigneeRef: " ephemeral:math " },
            { id: "s_str", goalId: "g1", expected: "Implement strings", assigneeRef: "ephemeral:strings" },
            { id: "s_test", goalId: "g1", needs: [" s_math ", "s_str"], expected: "Run tests", assigneeRef: "ephemeral:tests" },
          ],
        },
      },
      {
        action: "runStep",
        args: {
          stepId: " s_math ",
          target: {
            ephemeral: {
              prefabId: " worker-coder ",
              label: " math ",
              model: " fast-coder ",
              ownedPaths: [" src/math.ts ", "src/math.ts"],
            },
            guidance: " Keep pure functions ",
          },
        },
      },
      {
        action: "runStep",
        args: {
          stepId: "s_str",
          target: {
            ephemeral: { prefabId: "worker-coder", label: "strings", ownedPaths: ["src/strings.ts"] },
          },
        },
      },
      {
        action: "sign",
        args: { orderId: "ord-child", reportId: "rep-child-1", decision: { kind: "accept" } },
      },
      {
        action: "decide",
        args: { requestId: "req-1", outcome: "answer", reason: "Proceed with option A" },
      },
    ],
  }, undefined, undefined, undefined as never);

  const details = res.details as { ok: boolean; count: number; receipts: Array<{ action: string }> };
  assert.equal(details.ok, true);
  assert.equal(details.count, 5);
  assert.deepEqual(
    details.receipts.map((r) => r.action),
    ["updatePlan", "runStep", "runStep", "review", "resolveRequest"],
  );

  // Verify trimmed whitespace + defaulted needs: []
  const planCall = port.calls.find((c) => c.method === "updatePlan")!;
  const planArg = planCall.args[0] as G.PlanInput;
  assert.deepEqual(planArg.steps[0]?.needs, []);
  assert.equal(planArg.steps[0]?.id, "s_math");
  assert.equal(planArg.steps[0]?.assigneeRef, "ephemeral:math");

  // Verify ephemeral target normalized & deduplicated ownedPaths
  const runMath = port.calls.find((c) => c.method === "runStep" && c.args[0] === "s_math")!;
  const targetMath = runMath.args[1] as G.StepTarget;
  assert.equal(targetMath.mode, "run_single_node");
  assert.equal(targetMath.memberRef, undefined);
  assert.deepEqual(targetMath.ephemeral, {
    prefabId: "worker-coder",
    label: "math",
    model: "fast-coder",
    ownedPaths: ["src/math.ts"],
  });

  // Verify auto-filled review target & resolveRequest revision/digest from live turn context
  const reviewCall = port.calls.find((c) => c.method === "review")!;
  assert.deepEqual(reviewCall.args[0], {
    orderId: "ord-child",
    attempt: 2,
    reportId: "rep-child-1",
    reportSeq: 3,
    expectedRevision: 5,
  });
  const resolveCall = port.calls.find((c) => c.method === "resolveRequest")!;
  assert.deepEqual(resolveCall.args[0], {
    requestId: "req-1",
    expectedRequestRevision: 4,
    digest: "sha256-live-digest",
    outcome: "answer",
    reason: "Proceed with option A",
  });
});

test("auto-filled revision/digest STILL validates mismatches and rejects forged identity fields", async () => {
  const port = new RecordingPort();
  const pendingReq: G.RequestRecord = {
    id: "req-1",
    orderId: "ord-child",
    attempt: 1,
    revision: 3,
    requester: actor,
    recipient: actor,
    digest: "real-digest",
    state: "pending",
    input: { kind: "support", reason: "r", question: "q" },
  };
  const toolset = createGovernanceTools({
    port,
    ctx: baseCtx,
    inbox: ["m1"],
    requests: [pendingReq],
  });
  const resolveTool = toolset.tools.find((t) => t.name === "resolveRequest")!;

  await assert.rejects(
    resolveTool.execute("c1", {
      requestId: "req-1",
      expectedRequestRevision: 99,
      outcome: "approve",
      reason: "bad rev",
    }, undefined, undefined, undefined as never),
    /不一致/,
  );
  await assert.rejects(
    resolveTool.execute("c2", {
      requestId: "req-1",
      digest: "wrong-digest",
      outcome: "approve",
      reason: "bad digest",
    }, undefined, undefined, undefined as never),
    /摘要不一致/,
  );
  await assert.rejects(
    resolveTool.execute("c3", {
      requestId: "req-1",
      outcome: "approve",
      reason: "forged",
      actor: { kind: "commander" },
    }, undefined, undefined, undefined as never),
    /身份|宿主/,
  );
  assert.equal(port.calls.length, 0);
});

test("peer boardPost coexists with reads and one structural write without consuming write quota, and rejects forged identity", async () => {
  const port = new RecordingPort();
  const toolset = createGovernanceTools({
    port,
    ctx: baseCtx,
    inbox: ["m1"],
    snapshot: { order: makeOrder("ord-root", 2), goals: [], steps: [] },
  });
  const boardTool = toolset.tools.find((t) => t.name === "boardPost")!;
  const planTool = toolset.tools.find((t) => t.name === "updatePlan")!;
  assert.ok(boardTool, "boardPost must be mounted when port.postBoardMessage exists");

  // Rejects forged sender/from/actor
  for (const spoof of [{ from: { kind: "commander" } }, { sender: "C-02" }, { actor: "root" }]) {
    await assert.rejects(
      boardTool.execute("spoof", { body: "@C-02 hello", ...spoof }, undefined, undefined, undefined as never),
      /身份|宿主/,
    );
  }
  assert.equal(port.boardPosts.length, 0);

  // boardPost BEFORE write -> does NOT set wrote
  await boardTool.execute("bp-1", {
    body: "@C-02 API contract ready in contracts.md",
    kind: "handoff",
    mentions: ["C-02"],
    attachments: [{ kind: "file", ref: "missions/ord-root/contracts.md" }],
  }, undefined, undefined, undefined as never);
  assert.equal(toolset.wrote, false);

  // Structural write succeeds in the same turn
  await planTool.execute("plan-1", { handoff: { next: "Coordinate with C-02" } }, undefined, undefined, undefined as never);
  assert.equal(toolset.wrote, true);

  // Second boardPost AFTER structural write STILL succeeds!
  await boardTool.execute("bp-2", { body: "@C-02 follow-up note", kind: "update" }, undefined, undefined, undefined as never);
  assert.equal(port.boardPosts.length, 2);

  // After turn close, boardPost MUST fail (no stale replay)
  await toolset.close();
  await assert.rejects(
    boardTool.execute("bp-3", { body: "stale" }, undefined, undefined, undefined as never),
    /本回合已结束/,
  );
});

test("batch size ceiling supports up to 20 actions and clamps higher requests", () => {
  const port = new RecordingPort();
  const toolset = createGovernanceTools({
    port,
    ctx: baseCtx,
    inbox: ["m1"],
    snapshot: { order: makeOrder("ord-root", 2), goals: [], steps: [] },
    maxBatchSize: 50,
  } as Parameters<typeof createGovernanceTools>[0]);
  const batchTool = toolset.tools.find((t) => t.name === "governance_dispatch_batch")!;
  const schema = batchTool.parameters as { properties: { actions: { maxItems?: number } } };
  assert.equal(schema.properties.actions.maxItems, 20);
});

test("Commander Operational Playbook recipes parse cleanly and prompt obeys all invariants", () => {
  assert.ok(COMMANDER_BATCH_RECIPES.length >= 2);
  for (const recipe of COMMANDER_BATCH_RECIPES) {
    const parsed = parseBatchActions(recipe.payload, 10);
    assert.ok(parsed.actions.length >= 2, `recipe ${recipe.id} must have >=2 actions`);
  }
  assert.equal(COMMANDER_OPERATIONAL_PLAYBOOK.knowledgeRackSop.length, 3);
  assert.equal(COMMANDER_OPERATIONAL_PLAYBOOK.verificationEvidence.length, 4);

  const commanderPrompt = buildCommanderGovernancePrompt({
    objective: "Build parallel modules",
    missionCabinet: {
      cabinetRef: "cabinetId://cab-1",
      folderPath: "missions/ord-root",
      writable: true,
      constraintsDigest: "abcdef123456",
      constraintsExcerpt: "Keep API backward compatible",
    },
    ephemeralWorkers: [
      {
        workerId: "eph_1",
        orderId: "ord-root",
        stepId: "s_a",
        prefabId: "coder",
        label: "mod-a",
        status: "working",
        createdAt: 1,
        updatedAt: 2,
        currentTool: "edit",
        ephemeral: true,
      },
    ],
  });
  assert.match(commanderPrompt, /missions\/ord-root/);
  assert.match(commanderPrompt, /constraints#abcdef12/);
  assert.match(commanderPrompt, /mod-a\[working:edit\]/);
  assert.match(commanderPrompt, /作战手册/);
  assert.match(commanderPrompt, /contracts\.md/);
  assert.match(commanderPrompt, /constraints\.md/);
  assert.match(commanderPrompt, /delivery-evidence\.txt/);
  assert.match(commanderPrompt, /boardPost/);
  assert.doesNotMatch(commanderPrompt, /builtin:/, "commander prompt must not hardcode builtin: prefab literals");
  assert.doesNotMatch(commanderPrompt, /"goals"|"steps"/, "commander prompt must not inject quoted plan prefill keys");

  const fullPlaybook = renderCommanderPlaybook({ target: "full" });
  assert.match(fullPlaybook, /Depth-1/);
  assert.match(fullPlaybook, /ownedPaths/);

  const snap = snapshotPlan(
    {
      port: new RecordingPort(),
      ctx: baseCtx,
      inbox: [],
      missionCabinet: { cabinetRef: "cabinetId://cab-1", folderPath: "missions/ord-root", writable: true },
      snapshot: {
        order: makeOrder("ord-root", 2),
        goals: [{ id: "g1", title: "Done", status: "done" }],
        steps: [
          {
            id: "s_done",
            goalId: "g1",
            needs: [],
            expected: "A very long description that should be compacted once accepted".repeat(10),
            assignee: { ...domain, chamberPath: [], nodeUid: "w-1", incarnation: "inc-w-1", kind: "worker" },
            status: "accepted",
            execution: { kind: "run", runId: "run-1", actionId: "a-1" },
          },
        ],
      },
    },
    [],
  );
  assert.equal(snap.completedStepsCount, 1);
  assert.deepEqual(snap.steps?.[0], {
    id: "s_done",
    status: "accepted",
    execution: { kind: "run", runId: "run-1", actionId: "a-1" },
  });
  assert.equal(snap.missionCabinet?.folderPath, "missions/ord-root");
});
