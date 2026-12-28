/**
 * Protocol Friction, Unified Batch Schemas, Ephemeral Direct Step Tools, Optional Revision Auto-Fill,
 * and >= 60% Turn-1 Context Bloat Reduction tests for `@calcite/copilot/governance`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { missionBrief, type Governance as G } from "@calcite/contract";
import {
  ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES,
  ASSISTANT_GOVERNANCE_TOOL_NAMES,
  GOVERNANCE_TURN_ASSISTANT_TOOL_ALLOWLIST,
  assertAssistantGovernanceAllowlist,
  buildAssistantGovernanceTools,
  renderGovernanceTurnPrompt,
  scopeGovernanceView,
  type AssistantGovernanceClaim,
  type AssistantGovernanceHost,
  type AssistantGovernanceScopedView,
} from "./index.ts";
import { renderAssistantSystemPrompt, renderGovernanceBindingPrompt } from "../core/prompt-composer.ts";
import {
  ASSISTANT_WRITE_OR_EXEC_TOOLS,
  assertAssistantToolAllowlist,
  buildAssistantTools,
  InMemoryProposalSink,
  type AssistantInspectPorts,
} from "../tools.ts";
import { PrefabRegistry } from "@calcite/prefab";

const domain: G.Domain = { rootGraphId: "g-copilot-proto", branchId: "main" };
const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-proto" };
const baseLimits: G.Limits = {
  costMicros: 0,
  maxNodes: 16,
  maxDepth: 3,
  parallelism: 4,
  maxAttempts: 2,
  maxIdleTurns: 6,
};

function makeFakePort() {
  const calls: Array<{ method: string; ctx: G.TurnContext; args: unknown[] }> = [];
  const receipt = (ctx: G.ToolCall): G.Receipt => ({
    actionId: ctx.actionId,
    orderId: ctx.orderId,
    revision: ctx.revision + 1,
    outcome: "applied",
    ref: `ref-${ctx.actionId}`,
  });
  const port: G.CommanderPort = {
    async inspectScope(ctx) {
      calls.push({ method: "inspectScope", ctx, args: [] });
      return [];
    },
    async listCapabilities(ctx, query) {
      calls.push({ method: "listCapabilities", ctx, args: [query] });
      return [];
    },
    async updatePlan(ctx, input) {
      calls.push({ method: "updatePlan", ctx, args: [input] });
      return receipt(ctx);
    },
    async organizeScope(ctx, intents) {
      calls.push({ method: "organizeScope", ctx, args: [intents] });
      return receipt(ctx);
    },
    async issueOrder(ctx, stepId, objective, criteria, limits, references) {
      calls.push({ method: "issueOrder", ctx, args: [stepId, objective, criteria, limits, references] });
      return receipt(ctx);
    },
    async runStep(ctx, stepId, target) {
      calls.push({ method: "runStep", ctx, args: [stepId, target] });
      return receipt(ctx);
    },
    async report(ctx, submission) {
      calls.push({ method: "report", ctx, args: [submission] });
      return receipt(ctx);
    },
    async review(ctx, target, decision) {
      calls.push({ method: "review", ctx, args: [target, decision] });
      return receipt(ctx);
    },
    async reviewStep(ctx, stepId, runId, decision) {
      calls.push({ method: "reviewStep", ctx, args: [stepId, runId, decision] });
      return receipt(ctx);
    },
    async requestSupport(ctx, req) {
      calls.push({ method: "requestSupport", ctx, args: [req] });
      return receipt(ctx);
    },
    async resolveRequest(ctx, res) {
      calls.push({ method: "resolveRequest", ctx, args: [res] });
      return receipt(ctx);
    },
    async wait(ctx, stepIds, untilMs) {
      calls.push({ method: "wait", ctx, args: [stepIds, untilMs] });
      return receipt(ctx);
    },
  };
  return { port, calls };
}

function makeOrder(id: string, rev: number, status: G.Order["status"] = "running"): G.Order {
  return {
    id,
    issuer: endpoint,
    assignee: endpoint,
    attempt: 1,
    revision: rev,
    mode: "bounded",
    policyRevision: 1,
    objective: "Deliver modular math & string library with full unit tests",
    criteria: [
      { id: "c1", text: "math.ts exports add, multiply, clamp" },
      { id: "c2", text: "strings.ts exports slugify, truncate" },
      { id: "c3", text: "node --test passes 100%" },
    ],
    limits: baseLimits,
    status,
  };
}

function parseToolText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find((c) => c.type === "text")?.text ?? "";
}

test("copilot governance_dispatch_batch uses typed discriminated union (7 variants, default max 10) and mounts direct step tools", async () => {
  assert.equal(ASSISTANT_GOVERNANCE_TOOL_NAMES.length, 11, "base 11-tool contract preserved");
  assert.ok(ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES.includes("governance_run_step"));
  assert.ok(ASSISTANT_GOVERNANCE_SWARM_TOOL_NAMES.includes("governance_review_step"));

  const { port, calls } = makeFakePort();
  const boardCalls: unknown[] = [];
  const host: AssistantGovernanceHost = {
    domain,
    endpoint,
    start: () => ({ orderId: "ord-root", revision: 1 }),
    view: () => ({
      ...domain, seq: 1, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
    postBoardMessage: (input) => {
      boardCalls.push(input);
      return { ok: true, wokenOrderIds: [] };
    },
  };

  const pendingReq: G.RequestRecord = {
    id: "req-42",
    orderId: "ord-child",
    attempt: 1,
    revision: 2,
    requester: { ...domain, kind: "commander", chamberPath: [], nodeUid: "C-1", incarnation: "inc-1" },
    recipient: endpoint,
    digest: "digest-42",
    state: "pending",
    input: { kind: "support", reason: "confirm", question: "use v2?" },
  };

  const claim: AssistantGovernanceClaim = {
    ctx: { actor: endpoint, orderId: "ord-root", attempt: 1, lease: 1, revision: 1 },
    state: { order: makeOrder("ord-root", 1), goals: [], steps: [], expectedRevision: 0 },
    members: [],
    reports: [],
    children: [],
    requests: [pendingReq],
    messages: [],
    port,
    actionId: (tool, id) => `${tool}:${id}`,
  };

  const tools = buildAssistantGovernanceTools({ host, threadId: "th-proto", turnId: "t1", claim });
  const names = tools.map((t) => t.name);
  assert.ok(names.includes("governance_dispatch_batch"));
  assert.ok(names.includes("governance_run_step"));
  assert.ok(names.includes("governance_review_step"));
  assertAssistantToolAllowlist(names, { allowGovernanceTools: true });
  assertAssistantGovernanceAllowlist(names, names);

  const batchTool = tools.find((t) => t.name === "governance_dispatch_batch")!;
  const schema = batchTool.parameters as {
    properties: {
      actions: {
        maxItems?: number;
        items: { anyOf?: Array<{ properties?: { args?: Record<string, unknown> } }> };
      };
    };
  };
  assert.equal(schema.properties.actions.maxItems, 10);
  assert.equal(schema.properties.actions.items.anyOf?.length, 7);
  for (const variant of schema.properties.actions.items.anyOf ?? []) {
    assert.notEqual(variant.properties?.args?.additionalProperties, true);
  }

  // Board post + batch write coexist in the SAME turn
  const boardTool = tools.find((t) => t.name === "governance_board_post")!;
  const bpOut = JSON.parse(parseToolText(await boardTool.execute("bp1", { body: "Kickoff @all", kind: "brief" }, undefined, undefined, {} as never)));
  assert.equal(bpOut.ok, true);
  assert.equal(boardCalls.length, 1);

  const batchOut = JSON.parse(parseToolText(await batchTool.execute("b1", {
    actions: [
      {
        action: "updatePlan",
        args: {
          goals: [{ id: "g1", title: "Depth-1 ephemeral parallel" }],
          steps: [
            // omitted needs -> []
            { id: "s_math", goalId: "g1", expected: "math module", assigneeRef: "ephemeral:math" },
            { id: "s_str", goalId: "g1", expected: "strings module", assigneeRef: "ephemeral:strings" },
            { id: "s_test", goalId: "g1", needs: ["s_math", "s_str"], expected: "tests pass", assigneeRef: "ephemeral:tests" },
          ],
        },
      },
      {
        action: "runStep",
        args: {
          stepId: "s_math",
          target: { ephemeral: { prefabId: "coder", label: "math", ownedPaths: ["src/math.ts"] } },
        },
      },
      {
        action: "runStep",
        args: {
          stepId: "s_str",
          target: { ephemeral: { prefabId: "coder", label: "strings", ownedPaths: ["src/strings.ts"] } },
        },
      },
      {
        action: "resolveRequest",
        args: { requestId: "req-42", outcome: "answer", reason: "Yes, use v2" },
      },
    ],
  }, undefined, undefined, {} as never)));
  assert.equal(batchOut.ok, true, JSON.stringify(batchOut));
  assert.equal(batchOut.count, 4);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["updatePlan", "runStep", "runStep", "resolveRequest"],
  );
  const runArg = calls[1]!.args[1] as G.StepTarget;
  assert.equal(runArg.memberRef, undefined);
  assert.deepEqual(runArg.ephemeral, { prefabId: "coder", label: "math", ownedPaths: ["src/math.ts"] });
  assert.deepEqual(calls[3]!.args[0], {
    requestId: "req-42",
    expectedRequestRevision: 2,
    digest: "digest-42",
    outcome: "answer",
    reason: "Yes, use v2",
  });
});

test("optional expectedRevision auto-fills on revise_root / stop_root and allowConcurrent unlocks multi-root start", async () => {
  const startInputs: unknown[] = [];
  const reviseInputs: unknown[] = [];
  const stopInputs: unknown[] = [];
  const host: AssistantGovernanceHost = {
    domain,
    endpoint,
    start: (input) => {
      startInputs.push(input);
      return { orderId: `ord-${startInputs.length}`, revision: 1 };
    },
    view: () => ({
      ...domain, seq: 1, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    listActiveRoots: () => [
      {
        orderId: "ord-active",
        revision: 7,
        status: "running",
        objective: "Existing mission",
        criteria: [{ id: "c1", text: "done" }],
      },
    ],
    reviseRoot: (input) => {
      reviseInputs.push(input);
      return { actionId: input.idempotencyKey, orderId: input.orderId, revision: input.expectedRevision + 1, outcome: "applied" };
    },
    stopRoot: (input) => {
      stopInputs.push(input);
      return { actionId: input.idempotencyKey, orderId: input.orderId, revision: input.expectedRevision + 1, outcome: "applied" };
    },
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
  };

  // Default governance_start preserves active_root_exists
  const tools1 = buildAssistantGovernanceTools({ host, threadId: "th-proto", turnId: "t1" });
  const startTool1 = tools1.find((t) => t.name === "governance_start")!;
  const blocked = JSON.parse(parseToolText(await startTool1.execute("s1", {
    objective: "Second mission",
    criteria: [{ id: "c1", text: "ok" }],
    mode: "bounded",
  }, undefined, undefined, {} as never)));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "active_root_exists");

  // With allowConcurrent: true -> succeeds
  const allowed = JSON.parse(parseToolText(await startTool1.execute("s2", {
    objective: "Parallel mission",
    criteria: [{ id: "c1", text: "ok" }],
    mode: "bounded",
    allowConcurrent: true,
  }, undefined, undefined, {} as never)));
  assert.equal(allowed.ok, true);
  assert.equal((startInputs[0] as { allowConcurrent?: boolean }).allowConcurrent, true);

  // revise_root omitting expectedRevision auto-fills revision 7 from activeRoots
  const tools2 = buildAssistantGovernanceTools({ host, threadId: "th-proto", turnId: "t2" });
  const reviseTool = tools2.find((t) => t.name === "governance_revise_root")!;
  const revOut = JSON.parse(parseToolText(await reviseTool.execute("r1", {
    orderId: "ord-active",
    requirement: "Also export CJS types",
  }, undefined, undefined, {} as never)));
  assert.equal(revOut.ok, true);
  assert.equal((reviseInputs[0] as { expectedRevision: number }).expectedRevision, 7);

  // stop_root omitting expectedRevision auto-fills revision 7 from activeRoots
  const tools3 = buildAssistantGovernanceTools({ host, threadId: "th-proto", turnId: "t3" });
  const stopTool = tools3.find((t) => t.name === "governance_stop_root")!;
  const stopOut = JSON.parse(parseToolText(await stopTool.execute("st1", {
    orderId: "ord-active",
    reason: "Done by user",
  }, undefined, undefined, {} as never)));
  assert.equal(stopOut.ok, true);
  assert.equal((stopInputs[0] as { expectedRevision: number }).expectedRevision, 7);
});

test("Turn-1 renderGovernanceTurnPrompt cuts context bloat by >= 60% vs legacy Round-2 verbose dump", () => {
  // Build a realistic Round-2-style workspace state with 10 members, 6 steps carrying heavy delegationBrief/graphRevision,
  // 4 child orders, 15 inbox messages, mounted cabinets, and a mission Knowledge Rack.
  const members: G.Member[] = Array.from({ length: 10 }, (_, i) => ({
    key: { ...domain, chamberPath: ["sector-alpha", "sub-team-core"], nodeUid: `node_worker_${i}` },
    memberRef: `ref_${i}_${"a".repeat(24)}`,
    incarnation: `incarnation_${i}_${"b".repeat(24)}`,
    owner: { kind: "assistant" },
    ...(i < 3 ? { commanderId: `C-0${i + 1}` } : {}),
    active: true,
  }));

  const teamBrief: G.TeamBrief = {
    mode: "bounded",
    creation: true,
    delegation: true,
    issuer: "user",
    parallelism: 4,
    active: 2,
    queued: 1,
    localFree: 2,
    writeBlocked: false,
    writableActive: 1,
    writableQueued: 0,
    members: members.map((m, i) => ({
      uid: m.key.nodeUid,
      role: m.commanderId ? "commander" : "worker",
      prefab: m.commanderId ? "commander" : "engineer",
      label: `Specialist Node #${i + 1} for subsystem processing and verification`,
      busy: i < 2,
    })),
  };

  const heavySteps: G.Step[] = Array.from({ length: 6 }, (_, i) => {
    const step = {
      id: `step_${i + 1}`,
      goalId: "g1",
      needs: i > 0 ? [`step_${i}`] : [],
      expected: `Implement and verify subsystem module ${i + 1} with comprehensive edge-case handling, clean exports, and zero regression across dependent modules.`,
      assignee: {
        ...members[i]!.key,
        kind: "worker" as const,
        incarnation: members[i]!.incarnation,
      },
      graphRevision: {
        version: 12,
        minorSeq: 4,
        hash: "f".repeat(64),
        authorityHash: "e".repeat(64),
      },
      status: (i < 4 ? "accepted" : "ready") as G.Step["status"],
      ...(i < 4 ? { execution: { kind: "run" as const, runId: `run-step-${i + 1}`, actionId: `act-${i + 1}` } } : {}),
      // Simulated heavy delegationBrief attached by host commander-port on executed steps
      delegationBrief: {
        targetKind: "worker",
        ownerNodeUid: members[i]!.key.nodeUid,
        style: "standard",
        originalBriefText: "Detailed delegation brief instructions, acceptance requirements, material version ledger, and architectural context. ".repeat(18),
        materialVersions: [
          { ref: "missions/ord-root/contracts.md", version: "rev-2", source: "vault" },
          { ref: "missions/ord-root/constraints.md", version: "rev-3", source: "vault" },
        ],
        coreContract: {
          goal: "Implement module " + (i + 1),
          deliverables: ["clean implementation", "unit tests", "diff summary"],
          permissionBoundary: ["mode:run_single_node", "policyRevision:1"],
          evidenceRequirements: ["real test output", "git diff"],
        },
      },
    };
    return step as unknown as G.Step;
  });

  const children: G.Order[] = Array.from({ length: 4 }, (_, i) => ({
    ...makeOrder(`child-order-${i + 1}`, 3, i < 2 ? "cancelled" : "running"),
    parent: { orderId: "ord-root", stepId: `step_${i + 1}` },
    assignee: {
      ...domain,
      kind: "commander",
      chamberPath: ["sector-alpha"],
      nodeUid: `C-0${i + 1}`,
      incarnation: `inc-c-${i + 1}-${"c".repeat(24)}`,
    },
  }));

  const messages: G.Mail[] = Array.from({ length: 15 }, (_, i) => ({
    id: `mail-${i + 1}-${"d".repeat(16)}`,
    from: {
      ...domain,
      kind: "commander",
      chamberPath: ["sector-alpha"],
      nodeUid: `C-0${(i % 3) + 1}`,
      incarnation: `inc-c-${"e".repeat(20)}`,
    },
    to: endpoint,
    orderId: "ord-root",
    attempt: 1,
    idempotencyKey: `idem-${i + 1}`,
    payload: { kind: "continue", revision: i + 1 },
  }));

  const order = makeOrder("ord-root", 4, "running");
  const stateWrite: G.OrderWrite = {
    expectedRevision: 3,
    order,
    goals: [{ id: "g1", title: "Deliver modular library", status: "active" }],
    steps: heavySteps,
  };
  const missionCabinet: G.MissionCabinetInfo = {
    orderId: "ord-root",
    cabinetId: "cab-mission-1",
    cabinetRef: "cabinetId://cab-mission-1",
    folderPath: "missions/ord-root",
    writable: true,
    constraintsDigest: "1234567890abcdef",
    constraintsExcerpt: "Must pass node --test with zero warnings",
  };
  const claim: AssistantGovernanceClaim = {
    ctx: { actor: endpoint, orderId: "ord-root", attempt: 1, lease: 1, revision: 4 },
    state: stateWrite,
    teamBrief,
    members,
    reports: [],
    children,
    requests: [],
    messages,
    mountedCabinets: [
      { id: "cab-mission-1", title: "Mission Knowledge Rack", folder: "missions/ord-root", writable: true },
    ],
    missionCabinet,
    ephemeralWorkers: [
      {
        workerId: "eph_math_1",
        orderId: "ord-root",
        stepId: "step_5",
        prefabId: "coder",
        label: "math",
        status: "working",
        createdAt: 100,
        updatedAt: 200,
        currentTool: "edit_file",
        ephemeral: true,
      },
    ],
    port: makeFakePort().port,
    actionId: (t, id) => `${t}:${id}`,
  };

  const rawView: G.View = {
    ...domain,
    seq: 10,
    orders: [order, ...children],
    goalsByOrder: { "ord-root": stateWrite.goals },
    stepsByOrder: { "ord-root": heavySteps },
    pending: [],
    members,
    requests: [],
    balances: [],
    policies: {},
    previews: {},
    missionCabinet,
    ephemeralWorkers: claim.ephemeralWorkers,
  };
  const scoped: AssistantGovernanceScopedView = scopeGovernanceView(rawView, endpoint);
  assert.equal(scoped.missionCabinet?.folderPath, "missions/ord-root");
  assert.equal(scoped.ephemeralWorkers?.length, 1);

  // Reference legacy Round-2 verbose serializer (exact pre-refactor structure from prompt.ts)
  const legacyState = {
    teamBrief,
    claim: {
      orderId: claim.ctx.orderId,
      attempt: claim.ctx.attempt,
      revision: claim.ctx.revision,
      status: order.status,
      hold: order.hold ?? null,
      objective: order.objective,
      mission: missionBrief(stateWrite, {
        mountedCabinets: claim.mountedCabinets,
        team: teamBrief,
      }),
      criteria: order.criteria,
      requirements: order.requirements ?? [],
      mode: order.mode,
      limits: order.limits,
      assignee: order.assignee,
      issuer: order.issuer,
      goals: stateWrite.goals,
      steps: stateWrite.steps,
    },
    pendingRequests: [],
    pendingChildThreads: [],
    returnedEscalations: [],
    mountedCabinets: claim.mountedCabinets,
    childReports: [],
    rootReports: [],
    children: children.map((c) => ({
      id: c.id, status: c.status, attempt: c.attempt, revision: c.revision,
      assignee: c.assignee, activeReportId: c.activeReportId ?? null,
    })),
    members: members.map((m) => ({
      memberRef: m.memberRef, nodeUid: m.key.nodeUid, chamberPath: m.key.chamberPath,
      commanderId: m.commanderId ?? null, incarnation: m.incarnation, active: m.active,
    })),
    messages: messages.map((m) => ({
      id: m.id, from: m.from, orderId: m.orderId, attempt: m.attempt, kind: "message",
    })),
  };
  const legacyPrompt = [
    "[治理回合 · 系统自动触发]",
    "你负责综合交付和跨分支协调。teamBrief 列出直属成员、只读槽与独占写锁快照，空槽不保证模型服务有余量。",
    `你是 AI 助手根（threadId=th-proto），正在处理根任务 ord-root（第 1 次尝试）。`,
    "身份、租约、任务编号与动作编号已由宿主注入；工具参数不接受 actor / threadId / orderId / attempt / lease / digest 等身份或版本字段。",
    "当前任务：下方状态块给出目标、验收标准、计划、未消费消息、待决申请与待验收报告。常用工具与可展开入口：用 governance_view 按需展开缺失细节。",
    "只处理真实存在的待决项与已验收证据，不要编造申请、报告或编号。自任根任务的最终报告由用户签收，不要自我签收。结构变更只能通过 governance_organize 提交受限意图，禁止直接改图。",
    "职责：你承担用户代理人的判断职责，不是消息转发器。下级方案请示、问题求助或阶段性交付，能结合用户目标、对话上下文与文件柜自行判断的，直接用 governance_sign / governance_decide 批阅回复（可附 references）；仅涉及用户真实意图且无法判断时，才用 governance_request（或 hold_escalated+escalate）整理背景、备选方案与推荐意见提交用户。用户答复返回后，沿原问题链回传下级。",
    "每个治理回合最多一次写入；提交后结束本轮，宿主会再次唤醒。需要连续编排多个独立子任务时，优先在一次 governance_dispatch_batch 中打包完成（如 organizeScope + updatePlan + 多个独立 issueOrder/runStep）。在 Git 仓库中可写步骤会自动分配独立 Worktree 并行执行，互不阻塞；禁止在项目根目录遗留临时证据文件（如 delivery-evidence.txt），请直接将测试结果与 Diff 摘要写入交付报告。收到 `[Board @...]` 用户或团队中途引导消息时，必须立即吸收约束并向下级传达。没有可推进动作时直接结束，不要提交空报告或空计划。",
    "报告纪律：final 报告要求未验收步骤先完成或从计划中显式移除；证据只能引用已验收的运行或子报告。验收子报告前逐条核对冻结标准与证据（childReports / reviewEvidenceByOrder）。",
    "当前没有待决申请。",
    "当前没有待批阅的下级交流。",
    "当前没有待验收子报告。",
    "当前没有待签收根报告。",
    "GOVERNANCE_TURN_STATE_BEGIN",
    JSON.stringify(legacyState),
    "GOVERNANCE_TURN_STATE_END",
  ].join("\n");

  const leanPrompt = renderGovernanceTurnPrompt({ endpoint, claim, view: scoped });
  const legacyBytes = Buffer.byteLength(legacyPrompt, "utf8");
  const leanBytes = Buffer.byteLength(leanPrompt, "utf8");
  const reductionPct = ((legacyBytes - leanBytes) / legacyBytes) * 100;

  assert.ok(
    reductionPct >= 60,
    `Expected >= 60% Turn-1 prompt size reduction, got ${reductionPct.toFixed(1)}% (legacy=${legacyBytes}B, lean=${leanBytes}B)`,
  );
  assert.match(leanPrompt, /GOVERNANCE_TURN_STATE_BEGIN/);
  assert.match(leanPrompt, /GOVERNANCE_TURN_STATE_END/);
  assert.match(leanPrompt, /missions\/ord-root/);
  assert.match(leanPrompt, /1234567890abcdef/);
  assert.match(leanPrompt, /eph_math_1/);
  assert.doesNotMatch(leanPrompt, /builtin:/);
  assert.doesNotMatch(leanPrompt, /delegationBrief/);
  assert.doesNotMatch(leanPrompt, /graphRevision/);
});

test("autonomous governanceTurn strips validate_ops/OpenUI/stale state history and keeps static overhead <= 20 KB", () => {
  const { port } = makeFakePort();
  const host: AssistantGovernanceHost = {
    domain,
    endpoint,
    start: () => ({ orderId: "ord-root", revision: 1 }),
    view: () => ({
      ...domain, seq: 1, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
    postBoardMessage: () => ({ ok: true }),
    steerOrder: () => ({ ok: true }),
  };
  const claim: AssistantGovernanceClaim = {
    ctx: { actor: endpoint, orderId: "ord-root", attempt: 1, lease: 1, revision: 1 },
    state: { order: makeOrder("ord-root", 1), goals: [], steps: [], expectedRevision: 0 },
    members: [], reports: [], children: [], requests: [], messages: [],
    port, actionId: (t, id) => `${t}:${id}`,
  };
  const govTools = buildAssistantGovernanceTools({ host, threadId: "th-proto", turnId: "t1", claim });
  const prefabs = new PrefabRegistry({ workspaceDir: process.cwd() });
  prefabs.loadAll();
  const allAssistant = buildAssistantTools({
    graphId: domain.rootGraphId,
    store: { loadTopology: () => null, listGraphs: () => [], listVersions: () => [], listBranches: () => [] } as never,
    prefabs,
    sink: new InMemoryProposalSink(),
    permissionTier: "autorder",
    governanceBound: true,
    nextProposalId: () => "p1",
    now: () => 1,
    inspect: {
      vault: {
        listTree: () => ({ cabinets: [], files: [] }),
        search: () => [],
        outline: () => [],
        read: () => "",
        write: () => ({}),
        append: () => ({}),
      },
    } as unknown as AssistantInspectPorts,
  });
  const filteredAssistant = allAssistant.filter((t) => GOVERNANCE_TURN_ASSISTANT_TOOL_ALLOWLIST.has(t.name));
  assert.ok(!filteredAssistant.some((t) => t.name === "validate_ops"), "validate_ops (13.5KB) must be stripped on governanceTurn");
  assert.ok(filteredAssistant.some((t) => t.name === "read_workspace_file"));
  assert.ok(filteredAssistant.some((t) => t.name === "vault_write"));

  const history = [
    { id: "m1", role: "user" as const, content: "Build modular math & strings library", createdAt: 1 },
    {
      id: "m2",
      role: "user" as const,
      content: "[治理回合]\nGOVERNANCE_TURN_STATE_BEGIN\n" + "x".repeat(6000) + "\nGOVERNANCE_TURN_STATE_END",
      createdAt: 2,
    },
  ];
  const govSys = renderAssistantSystemPrompt({
    graphId: domain.rootGraphId,
    history,
    permissionTier: "autorder",
    governanceBound: true,
    governanceTurn: true,
    governance: renderGovernanceBindingPrompt("dispatch"),
    toolNames: [...filteredAssistant, ...govTools].map((t) => t.name),
  });
  assert.doesNotMatch(govSys, /```openui|OpenUI/, "OpenUI chat guide must be skipped during autonomous governanceTurn");
  assert.doesNotMatch(govSys, /GOVERNANCE_TURN_STATE_BEGIN|x{100}/, "prior state blocks must be stripped from history");
  assert.match(govSys, /Build modular math & strings library/, "original user goal must stay visible");

  // Interactive chat mode still retains OpenUI prompt guide & validate_ops
  const chatSys = renderAssistantSystemPrompt({
    graphId: domain.rootGraphId,
    history: [history[0]!],
    permissionTier: "copilot",
    governanceBound: false,
    toolNames: allAssistant.map((t) => t.name),
  });
  assert.match(chatSys, /openui/i);
  assert.ok(allAssistant.filter((t) => !ASSISTANT_WRITE_OR_EXEC_TOOLS.has(t.name as never)).some((t) => t.name === "validate_ops"));

  const toolBytes = (list: readonly { name: string; description?: string; parameters?: unknown }[]) =>
    list.reduce((sum, t) => sum + Buffer.byteLength(JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }), "utf8"), 0);
  const totalStaticBytes = toolBytes(govTools) + toolBytes(filteredAssistant) + Buffer.byteLength(govSys, "utf8");
  assert.ok(
    totalStaticBytes <= 20_000,
    `Expected total governanceTurn static overhead <= 20,000B, got ${totalStaticBytes}B`,
  );
});

test("renderGovernanceTurnPrompt injects Depth-2 delegate recipe (范式3) when canvas commanders exist and delegation is enabled", () => {
  const { port } = makeFakePort();
  const c1: G.Member = {
    key: { ...domain, chamberPath: [], nodeUid: "C-01" },
    memberRef: "ref-c01",
    incarnation: "inc-c01",
    owner: { kind: "assistant" },
    commanderId: "C-01",
    active: true,
  };
  const c2: G.Member = {
    key: { ...domain, chamberPath: [], nodeUid: "C-02" },
    memberRef: "ref-c02",
    incarnation: "inc-c02",
    owner: { kind: "assistant" },
    commanderId: "C-02",
    active: true,
  };
  const makeClaim = (members: G.Member[], delegation = true): AssistantGovernanceClaim => ({
    ctx: { actor: endpoint, orderId: "ord-d2", attempt: 1, lease: 1, revision: 1 },
    state: { order: makeOrder("ord-d2", 1), goals: [], steps: [], expectedRevision: 0 },
    teamBrief: {
      mode: "bounded",
      creation: false,
      delegation,
      issuer: "user",
      parallelism: 4,
      active: 0,
      queued: 0,
      writeBlocked: false,
      members: [],
    },
    members,
    reports: [],
    children: [],
    requests: [],
    messages: [],
    port,
    actionId: (t, id) => `${t}:${id}`,
  });
  const emptyView: AssistantGovernanceScopedView = {
    domain, endpoint, roots: [], children: [], pending: [], requests: [],
    balances: [], policies: {}, members: [], acceptedWorkByOrder: {},
  };

  // With commanders + delegation enabled -> 范式3 included with valid JSON batch payload
  const withCmds = renderGovernanceTurnPrompt({ endpoint, claim: makeClaim([c1, c2], true), view: emptyView });
  assert.match(withCmds, /范式3\(分层委派已有子指挥\):/);
  assert.match(withCmds, /<commanderMemberRef1>/);
  assert.match(withCmds, /"action":"delegate"/);
  assert.doesNotMatch(withCmds, /builtin:/);
  const match = withCmds.match(/范式3\(分层委派已有子指挥\):(\{[^\n]+\})/);
  assert.ok(match, "范式3 must contain a single-line JSON payload");
  const parsed = JSON.parse(match[1]!) as { actions: Array<{ action: string }> };
  assert.deepEqual(parsed.actions.map((a) => a.action), ["plan", "delegate", "delegate"]);

  // Without commanders OR delegation=false -> 范式3 omitted (no bloat on Depth-1 missions)
  const noCmds = renderGovernanceTurnPrompt({ endpoint, claim: makeClaim([], true), view: emptyView });
  assert.doesNotMatch(noCmds, /范式3/);
  const noDeleg = renderGovernanceTurnPrompt({ endpoint, claim: makeClaim([c1, c2], false), view: emptyView });
  assert.doesNotMatch(noDeleg, /范式3/);
});
