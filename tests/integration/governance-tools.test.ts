/**
 * G16 · T10：Pi 指挥官治理工具。
 *
 * 覆盖：
 * - 工具声明与 CommanderPort 一一对应（10 个写工具 + 2 个只读工具）；
 * - 只读工具同回合可重复调用且查询透传；
 * - 每个写工具至少一个拒绝用例：伪造身份、未知字段、缺参；
 * - 每回合只允许一次写入（串行与并发），失败不消耗额度；
 * - 回合结束/租约变化后旧工具必须失败，工具层不缓存、不重放；
 * - PiNodeExecutorV2 指挥官回合使用全新会话+新工具集，旧 <commander_state>、
 *   旧 plan、旧状态文件、旧 TurnContext 不进入下一回合；非指挥官行为不变。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalDeepEqual,
  type CompiledNodePlan,
  type ExecutorCreateContextV2,
  type Governance as G,
  type GraphTopologyDef,
  type NodeConfig,
  type NodeRequestV2,
} from "@calcite/contract";
import {
  buildAssistantGovernanceTools,
  type AssistantGovernanceClaim,
  type AssistantGovernanceHost,
} from "@calcite/copilot";
import { createCalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import {
  createConfinedPiTools,
  createGovernanceTools,
  GOVERNANCE_READONLY_TOOLS,
  GOVERNANCE_TOOL_NAMES,
  GOVERNANCE_WRITE_TOOLS,
  PathSandbox,
  PiNodeExecutorV2,
  resolveGovernanceTurnToolWhitelist,
  type ChildReportEvidence,
  type GovernanceToolset,
  type GovernanceTurn,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";

type GovernancePiTool = GovernanceToolset["tools"][number];

const domain = { rootGraphId: "g", branchId: "b" } as const;
const actor: G.Endpoint = {
  ...domain,
  kind: "commander",
  chamberPath: ["c1"],
  nodeUid: "C-01",
  incarnation: "inc-C-01",
};
const turnCtx: G.TurnContext = { actor, orderId: "order-root", attempt: 1, lease: 7, revision: 3 };
const inbox = ["msg-1", "msg-2"];

function member(uid: string, commanderId?: string): G.Member {
  return {
    key: { ...domain, chamberPath: ["c1"], nodeUid: uid },
    memberRef: `m-${uid}`,
    incarnation: `inc-${uid}`,
    active: true,
    ...(commanderId ? { commanderId } : {}),
  };
}

const members: G.Member[] = [member("C-02", "C-02"), member("w-1")];
const capabilities: G.Capability[] = [
  {
    prefabId: "builtin:reader",
    revisionHash: "hash-reader",
    purpose: "读取与核验",
    inputs: ["in"],
    outputs: ["out"],
    allowedBindings: ["in"],
    access: "read",
  },
];

interface PortCall {
  method: keyof G.CommanderPort;
  ctx: G.TurnContext;
  actionId: string;
  args: unknown[];
}

/** 记录调用的假端口；verify 与 fixedTeamPort 一样只认宿主绑定的回合。 */
class FakePort implements G.CommanderPort {
  readonly calls: PortCall[] = [];
  expected: G.TurnContext;
  denyResolve = false;

  constructor(expected: G.TurnContext) {
    this.expected = structuredClone(expected);
  }

  private verify(ctx: G.TurnContext): void {
    // 与 fixedTeamPort 相同：只比较身份五元组，actionId 是工具层追加的请求键。
    const { actor, orderId, attempt, lease, revision } = ctx;
    if (!canonicalDeepEqual({ actor, orderId, attempt, lease, revision }, this.expected)) {
      throw new Error("工具调用与当前回合不符");
    }
  }

  private record(
    method: keyof G.CommanderPort,
    ctx: G.TurnContext,
    args: unknown[],
    actionId = "",
  ): void {
    this.calls.push({ method, ctx: structuredClone(ctx), actionId, args: structuredClone(args) });
  }

  private receipt(ctx: G.ToolCall, outcome: G.Receipt["outcome"] = "applied"): G.Receipt {
    return {
      actionId: ctx.actionId,
      orderId: ctx.orderId,
      revision: ctx.revision + 1,
      outcome,
      ref: `ref-${ctx.actionId}`,
    };
  }

  async inspectScope(ctx: G.TurnContext): Promise<readonly G.Member[]> {
    this.verify(ctx);
    this.record("inspectScope", ctx, []);
    return structuredClone(members);
  }

  async listCapabilities(ctx: G.TurnContext, query: string): Promise<G.Capability[]> {
    this.verify(ctx);
    this.record("listCapabilities", ctx, [query]);
    return structuredClone(capabilities);
  }

  async updatePlan(ctx: G.ToolCall, input: G.PlanInput): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("updatePlan", ctx, [input], ctx.actionId);
    return this.receipt(ctx);
  }

  async organizeScope(ctx: G.ToolCall, intents: G.Intent[]): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("organizeScope", ctx, [intents], ctx.actionId);
    return this.receipt(ctx, "pending");
  }

  async issueOrder(
    ctx: G.ToolCall,
    stepId: string,
    objective: string,
    criteria: G.Order["criteria"],
    limits: G.Limits,
  ): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("issueOrder", ctx, [stepId, objective, criteria, limits], ctx.actionId);
    return this.receipt(ctx);
  }

  async runStep(ctx: G.ToolCall, stepId: string, target: G.StepTarget): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("runStep", ctx, [stepId, target], ctx.actionId);
    return this.receipt(ctx, "pending");
  }

  async report(ctx: G.ToolCall, submission: G.ReportInput): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("report", ctx, [submission], ctx.actionId);
    return this.receipt(ctx);
  }

  async review(
    ctx: G.ToolCall,
    target: G.ReviewTarget,
    decision: G.Decision,
  ): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("review", ctx, [target, decision], ctx.actionId);
    return this.receipt(ctx);
  }

  async reviewStep(
    ctx: G.ToolCall,
    stepId: string,
    runId: string,
    decision: G.Decision,
  ): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("reviewStep", ctx, [stepId, runId, decision], ctx.actionId);
    return this.receipt(ctx);
  }

  async requestSupport(ctx: G.ToolCall, request: G.RequestInput): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("requestSupport", ctx, [request], ctx.actionId);
    return this.receipt(ctx);
  }

  async resolveRequest(ctx: G.ToolCall, resolution: G.Resolution): Promise<G.Receipt> {
    this.verify(ctx);
    if (this.denyResolve) throw new Error("无权决定该申请");
    this.record("resolveRequest", ctx, [resolution], ctx.actionId);
    return this.receipt(ctx);
  }

  async wait(ctx: G.ToolCall, stepIds: string[], untilMs: number): Promise<G.Receipt> {
    this.verify(ctx);
    this.record("wait", ctx, [stepIds, untilMs], ctx.actionId);
    return this.receipt(ctx);
  }
}

const WRITE_IDS = [
  "updatePlan",
  "organizeScope",
  "issueOrder",
  "runStep",
  "report",
  "review",
  "reviewStep",
  "requestSupport",
  "resolveRequest",
  "wait",
] as const;

type WriteId = (typeof WRITE_IDS)[number];

const VALID_WRITE_ARGS: Record<WriteId, Record<string, unknown>> = {
  updatePlan: {
    goals: [{ id: "goal-1", title: "组织交付" }],
    steps: [
      {
        id: "step-1",
        goalId: "goal-1",
        needs: [],
        expected: "可核验产物",
        assigneeRef: "m-w-1",
      },
    ],
  },
  organizeScope: {
    intents: [{ kind: "create", ref: "helper", prefabId: "builtin:reader", purpose: "并行核验" }],
  },
  issueOrder: {
    stepId: "step-1",
    objective: "核验子任务",
    criteria: [{ id: "proof", text: "给出证据" }],
    limits: {
      costMicros: 300,
      maxNodes: 4,
      maxDepth: 2,
      parallelism: 1,
      maxAttempts: 2,
      maxIdleTurns: 3,
    },
  },
  runStep: { stepId: "step-1", target: { mode: "run_single_node", memberRef: "m-w-1" } },
  report: { final: false, summary: "进行中", proofs: [] },
  review: {
    target: {
      orderId: "order-child",
      attempt: 1,
      reportId: "report-1",
      reportSeq: 1,
      expectedRevision: 1,
    },
    decision: { kind: "accept" },
  },
  reviewStep: { stepId: "step-1", runId: "run-1", decision: { kind: "accept" } },
  requestSupport: { kind: "support", reason: "需要确认", question: "能否批准？" },
  resolveRequest: {
    requestId: "req-1",
    expectedRequestRevision: 1,
    digest: "digest-1",
    outcome: "approve",
    reason: "同意",
  },
  wait: { stepIds: ["step-1"], untilMs: 1_800_000_000_000 },
};

const MISSING_FIELD: Record<WriteId, string> = {
  updatePlan: "goals",
  organizeScope: "intents",
  issueOrder: "stepId",
  runStep: "target",
  report: "final",
  review: "target",
  reviewStep: "runId",
  requestSupport: "question",
  resolveRequest: "digest",
  wait: "untilMs",
};

function makeToolset(
  options: { ctx?: G.TurnContext; fake?: FakePort; release?: () => void | Promise<void> } = {},
): { fake: FakePort; toolset: GovernanceToolset } {
  const ctx = options.ctx ?? turnCtx;
  const fake = options.fake ?? new FakePort(ctx);
  const toolset = createGovernanceTools({
    port: fake,
    ctx,
    inbox,
    ...(options.release ? { release: options.release } : {}),
  });
  return { fake, toolset };
}

function tool(toolset: GovernanceToolset, name: string): GovernancePiTool {
  const found = toolset.tools.find((entry) => entry.name === name);
  assert.ok(found, `工具集缺少 ${name}`);
  return found;
}

async function callTool(entry: GovernancePiTool, args: unknown): Promise<unknown> {
  const result = await entry.execute("call-1", args, undefined, undefined, undefined as never);
  assert.ok(Array.isArray(result.content));
  return result.details;
}

function writeArgs(id: WriteId): Record<string, unknown> {
  return structuredClone(VALID_WRITE_ARGS[id]);
}

test("runStep 只将本次调参交给工作步骤，不能夹带工具授权", async () => {
  const temporary = { persona: "reviewer", model: "example", provider: "local", thinkingLevel: "high", maxTokens: 256 };
  const { fake, toolset } = makeToolset();
  const target = { memberRef: "m-w-1", temporary };
  await callTool(tool(toolset, "runStep"), { stepId: "step-1", target });
  assert.deepEqual(fake.calls[0]?.args, ["step-1", { ...target, mode: "run_single_node" }]);
  for (const invalid of [{tools:["bash"]}, {maxTokens:0}, {thinkingLevel:"invalid"}, {}]) {
    const fresh = makeToolset();
    await assert.rejects(callTool(tool(fresh.toolset, "runStep"), {
      stepId: "step-1", target: {...target, temporary: invalid},
    }), /工作节点/);
    assert.equal(fresh.fake.calls.length, 0);
  }
});

test("runStep 默认点名一个成员，明确要求时才包含上游", async () => {
  for (const mode of [undefined, "run_to_node"]) {
    const { fake, toolset } = makeToolset();
    const target = { memberRef: "m-w-1", ...(mode ? { mode } : {}) };
    await callTool(tool(toolset, "runStep"), { stepId: "step-1", target });
    assert.deepEqual(fake.calls[0]?.args, ["step-1", { ...target, mode: mode ?? "run_single_node" }]);
  }
});

function cleanup(t: { after: (fn: () => void) => void }, dir: string): void {
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    } catch {
      /* ignore */
    }
  });
}

test("G16 工具声明与 CommanderPort 一一对应：10 个写工具 + 2 个只读工具", () => {
  assert.deepEqual([...GOVERNANCE_READONLY_TOOLS].sort(), ["inspectScope", "listCapabilities"]);
  assert.deepEqual([...GOVERNANCE_WRITE_TOOLS].sort(), [...WRITE_IDS].sort());
  assert.deepEqual(
    [...GOVERNANCE_READONLY_TOOLS, ...GOVERNANCE_WRITE_TOOLS].sort(),
    [
      "inspectScope",
      "listCapabilities",
      "updatePlan",
      "organizeScope",
      "issueOrder",
      "runStep",
      "report",
      "review",
      "reviewStep",
      "requestSupport",
      "resolveRequest",
      "wait",
    ].sort(),
  );
});

test("指挥官可只写交接，按需查询本单日志，不接受伪造执行状态", async () => {
  const fake = new FakePort(turnCtx);
  const journal = [{revision:3,attempt:1,changes:["w accepted"]}];
  const toolset = createGovernanceTools({ctx:turnCtx,port:fake,inbox,readJournal:()=>journal});
  assert.deepEqual(await callTool(tool(toolset,"inspectScope"),{journal:true}),{journal});
  const plan = tool(toolset,"updatePlan");
  await assert.rejects(callTool(plan,{handoff:{status:"accepted"}}),/交接字段/);
  const handoff = {decision:"接口未定，先用模拟数据",next:"联调"};
  await callTool(plan,{handoff});
  assert.deepEqual(fake.calls.at(-1)?.args,[{handoff}]);
});

test("只读工具同回合可多次调用，查询与成员结果原样透传", async () => {
  const { fake, toolset } = makeToolset();
  const scope1 = (await callTool(tool(toolset, "inspectScope"), {})) as {
    members: G.Member[];
    inbox: string[];
    orderId: string;
  };
  const scope2 = (await callTool(tool(toolset, "inspectScope"), {})) as {
    members: G.Member[];
  };
  assert.deepEqual(scope1.members, members);
  assert.deepEqual(scope2.members, members);
  assert.deepEqual(scope1.inbox, inbox);
  assert.equal(scope1.orderId, turnCtx.orderId);

  const caps1 = await callTool(tool(toolset, "listCapabilities"), { query: "reader" });
  const caps2 = await callTool(tool(toolset, "listCapabilities"), { query: "" });
  assert.deepEqual(caps1, capabilities);
  assert.deepEqual(caps2, capabilities);

  assert.equal(fake.calls.length, 4);
  assert.deepEqual(
    fake.calls.map((call) => call.method),
    ["inspectScope", "inspectScope", "listCapabilities", "listCapabilities"],
  );
  assert.deepEqual(
    fake.calls.filter((call) => call.method === "listCapabilities").map((call) => call.args[0]),
    ["reader", ""],
  );
  assert.equal(toolset.wrote, false);
});

test("inspectScope 注入当前订单与既有计划：ready 步骤直接给出 assigneeRef", async () => {
  const ctx = turnCtx;
  const fake = new FakePort(ctx);
  const worker = members.find((item) => !item.commanderId)!;
  const order: G.Order = {
    id: ctx.orderId,
    issuer: actor,
    assignee: actor,
    attempt: ctx.attempt,
    revision: ctx.revision,
    mode: "bounded",
    policyRevision: 1,
    objective: "审查前后端并产出可追溯报告",
    criteria: [{ id: "c1", text: "附 file:line" }],
    limits: { costMicros: 1000, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    deadlineMs: 10_000,
    status: "running",
  };
  const toolset = createGovernanceTools({
    port: fake,
    ctx,
    inbox,
    snapshot: {
      order,
      goals: [{ id: "g1", title: "检查", status: "pending" }],
      steps: [{
        id: "s1",
        goalId: "g1",
        needs: [],
        expected: "报告",
        assignee: { ...worker.key, kind: "worker", incarnation: worker.incarnation },
        status: "ready",
      }],
    },
  });
  const inspected = (await callTool(tool(toolset, "inspectScope"), {})) as {
    order: { objective: string };
    goals: Array<{ id: string; status: string }>;
    steps: Array<{ id: string; status: string; assigneeRef: string | null }>;
  };
  assert.equal(inspected.order.objective, order.objective, "新会话必须能看到订单目标");
  assert.deepEqual(inspected.goals.map((goal) => goal.status), ["pending"]);
  assert.equal(inspected.steps[0]!.status, "ready");
  assert.equal(inspected.steps[0]!.assigneeRef, worker.memberRef,
    "ready 步骤必须直接给出 runStep 可用的 memberRef");
});

test("inspectScope 明确列出 proof.ref 合法引用：已验收运行 runId 与已验收子报告 id", async () => {
  const ctx = turnCtx;
  const fake = new FakePort(ctx);
  const worker = members.find((item) => !item.commanderId)!;
  const order: G.Order = {
    id: ctx.orderId,
    issuer: actor,
    assignee: actor,
    attempt: ctx.attempt,
    revision: ctx.revision,
    mode: "bounded",
    policyRevision: 1,
    objective: "报告合法引用",
    criteria: [{ id: "proof", text: "source" }],
    limits: { costMicros: 0, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 4 },
    deadlineMs: 10_000,
    status: "running",
  };
  const assignee = { ...worker.key, kind: "worker" as const, incarnation: worker.incarnation };
  const toolset = createGovernanceTools({
    port: fake,
    ctx,
    inbox,
    snapshot: {
      order,
      goals: [{ id: "g1", title: "核验", status: "done" }],
      steps: [
        { id: "s1", goalId: "g1", needs: [], expected: "证据", assignee,
          status: "accepted", execution: { kind: "run", runId: "run-g-accepted", actionId: "a1" } },
        { id: "s2", goalId: "g1", needs: ["s1"], expected: "子报告", assignee,
          status: "accepted", execution: { kind: "child", orderId: "child-1" } },
        { id: "s3", goalId: "g1", needs: ["s2"], expected: "未完成", assignee, status: "running" },
      ],
    },
    // 计划快照只有子单 orderId；已验收子报告 id 必须由宿主显式注入。
    acceptedWork: { childReports: ["turn/child-report-accepted"] },
  });
  const inspected = (await callTool(tool(toolset, "inspectScope"), {})) as {
    acceptedWork: { runs: string[]; childReports: string[]; note: string };
  };
  assert.deepEqual(inspected.acceptedWork.runs, ["run-g-accepted"],
    "已验收运行 runId 必须直接从计划快照列出");
  assert.deepEqual(inspected.acceptedWork.childReports, ["turn/child-report-accepted"],
    "已验收子报告 id 必须由宿主注入并列出");
  assert.match(inspected.acceptedWork.note, /订单号/);
  assert.match(inspected.acceptedWork.note, /未验收/);
});

test("inspectScope 给出待验收子报告的 criterion→proof→artifact excerpt 与 evidenceHint", async () => {
  const ctx = turnCtx;
  const evidence: ChildReportEvidence = {
    orderId: "child-order",
    reportId: "turn/child-report",
    attempt: 1,
    status: "awaiting_review",
    objective: "审计前端质量",
    criteria: [
      { id: "FE-1", text: "覆盖 apps/workbench/web/src 的组件" },
      { id: "FE-2", text: "tsconfig include 前端类型覆盖" },
    ],
    proofs: [
      {
        criterionId: "FE-1",
        ref: "run-front",
        artifact: {
          runId: "run-front",
          status: "completed",
          digest: "a".repeat(64),
          path: ".calcite/archive/run-front.json",
          bytes: 512,
          excerpt: "覆盖 apps/workbench/web/src 的组件与覆盖清单。",
          truncated: false,
          scannedBytes: 512,
          excerptBytes: 128,
          truncatedForScan: false,
        },
      },
      {
        criterionId: "FE-2",
        ref: "run-review",
        artifact: {
          runId: "run-review",
          status: "completed",
          digest: "b".repeat(64),
          bytes: 32,
          excerpt: "independent review passed.",
          truncated: false,
          scannedBytes: 32,
          excerptBytes: 32,
          truncatedForScan: false,
        },
        evidenceHint: "在完整产物中未找到标准关键词（已扫描 32 bytes），请核查",
      },
    ],
  };
  const toolset = createGovernanceTools({
    port: new FakePort(ctx),
    ctx,
    inbox,
    childReports: [evidence],
  });
  const inspected = (await callTool(tool(toolset, "inspectScope"), {})) as {
    childReports: ChildReportEvidence[];
  };
  assert.deepEqual(inspected.childReports, [evidence]);
  assert.equal(inspected.childReports[0]!.criteria.length, 2);
  assert.equal(inspected.childReports[0]!.proofs[0]!.artifact?.digest, "a".repeat(64));
  assert.match(inspected.childReports[0]!.proofs[1]!.evidenceHint!, /请核查/);

  const review = tool(toolset, "review");
  const reviewDescription = String((review as { description?: unknown }).description ?? "");
  assert.match(reviewDescription, /inspectScope\.childReports/);
  assert.match(reviewDescription, /criterionIds/);
  assert.match(reviewDescription, /structurally complete|结构完整/);
});

test("动作编号只由宿主 TurnContext 与收件箱派生：同回合稳定、跨回合变化", () => {
  const first = makeToolset().toolset.actionId;
  const same = makeToolset().toolset.actionId;
  const nextLease = makeToolset({ ctx: { ...turnCtx, lease: turnCtx.lease + 1 } }).toolset.actionId;
  assert.match(first, /^turn\/[0-9a-f]{64}$/);
  assert.equal(first, same);
  assert.notEqual(first, nextLease);
});

test("每个写工具都能用合法参数提交一次，端口收到的身份与宿主 TurnContext 完全一致", async () => {
  for (const id of WRITE_IDS) {
    const { fake, toolset } = makeToolset();
    const receipt = (await callTool(tool(toolset, id), writeArgs(id))) as G.Receipt;

    assert.equal(fake.calls.length, 1, `${id} 应只转发一次`);
    const call = fake.calls[0]!;
    assert.equal(call.method, id);
    const { actor: seenActor, orderId, attempt, lease, revision } = call.ctx;
    assert.ok(
      canonicalDeepEqual(
        { actor: seenActor, orderId, attempt, lease, revision },
        turnCtx,
      ),
      `${id} 必须使用宿主注入的 TurnContext`,
    );
    assert.equal(call.actionId, toolset.actionId, `${id} 的 actionId 必须由工具层派生`);
    assert.equal(receipt.orderId, turnCtx.orderId);
    assert.ok(receipt.actionId.startsWith("turn/"));
    assert.equal(toolset.wrote, true);
    await toolset.close();
  }
});

test("每个写工具拒绝伪造身份字段、未知字段与缺参，且一次都不转发给端口", async () => {
  for (const id of WRITE_IDS) {
    const { fake, toolset } = makeToolset();
    const entry = tool(toolset, id);

    await assert.rejects(
      callTool(entry, { ...writeArgs(id), actor: { kind: "commander", nodeUid: "fake" } }),
      /身份|宿主/,
      `${id} 必须拒绝模型自报 actor`,
    );
    await assert.rejects(
      callTool(entry, { ...writeArgs(id), orderId: "forged-order" }),
      /身份|宿主/,
      `${id} 必须拒绝模型自报 orderId`,
    );
    await assert.rejects(
      callTool(entry, { ...writeArgs(id), revision: 999 }),
      /身份|宿主/,
      `${id} 必须拒绝模型自报 revision`,
    );
    await assert.rejects(
      callTool(entry, { ...writeArgs(id), unexpected: true }),
      /未支持字段/,
      `${id} 必须拒绝未知字段`,
    );

    const missing = writeArgs(id);
    delete missing[MISSING_FIELD[id]];
    await assert.rejects(callTool(entry, missing), /缺少必填字段/, `${id} 必须拒绝缺参`);

    assert.equal(fake.calls.length, 0, `${id} 的拒绝不能到达端口`);
    assert.equal(toolset.wrote, false);
    await toolset.close();
  }
});

test("嵌套字段同样严格：计划步骤、limits、组织意图夹带字段全部拒绝", async () => {
  const { fake, toolset } = makeToolset();
  const plan = writeArgs("updatePlan") as {
    goals: unknown[];
    steps: Array<Record<string, unknown>>;
  };
  await assert.rejects(
    callTool(tool(toolset, "updatePlan"), {
      goals: plan.goals,
      steps: [{ ...plan.steps[0], status: "ready" }],
    }),
    /未支持字段/,
  );

  const order = writeArgs("issueOrder") as {
    stepId: string;
    objective: string;
    criteria: unknown;
    limits: Record<string, unknown>;
  };
  await assert.rejects(
    callTool(tool(toolset, "issueOrder"), {
      ...order,
      limits: { ...order.limits, budget: 10 },
    }),
    /未支持字段/,
  );

  await assert.rejects(
    callTool(tool(toolset, "organizeScope"), {
      intents: [
        {
          kind: "create",
          ref: "x",
          prefabId: "builtin:reader",
          purpose: "越权",
          ownerCommanderId: "C-99",
        },
      ],
    }),
    /身份|宿主/,
  );

  // 申请类型也受限：图申请必须由 organizeScope 预演产生，不能让模型直接拼。
  await assert.rejects(
    callTool(tool(toolset, "requestSupport"), {
      kind: "graph",
      reason: "直接改图",
      previewRef: "p",
      expected: { version: 1, minorSeq: 0, hash: "h", authorityHash: "a" },
    }),
    /图申请不能由模型直接提交/,
  );
  assert.equal(fake.calls.length, 0);
});

test("T10 两端模型侧定义一致：organize 参数按 kind 闭合、数组非空，真实适配层保留三种字段集", () => {
  const { toolset } = makeToolset();
  const commander = tool(toolset, "organizeScope");
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-t10-schema" };
  const host = {
    domain: { ...domain },
    endpoint,
    start: () => ({ orderId: "order-t10-schema", revision: 1 }),
    view: () => ({
      ...domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" as const }),
    authorizeStart: () => {},
  } as AssistantGovernanceHost;
  const claim = {
    ctx: { actor: endpoint, orderId: "order-t10-schema", attempt: 1, lease: 1, revision: 1 },
    state: { order: { id: "order-t10-schema" }, goals: [], steps: [], expectedRevision: null },
    members: [], reports: [], children: [], requests: [], messages: [],
    port: {} as G.CommanderPort,
    actionId: () => "t10",
  } as unknown as AssistantGovernanceClaim;
  const assistant = buildAssistantGovernanceTools({
    host, threadId: "th-t10-schema", turnId: "t10", claim,
  }).find((entry) => entry.name === "governance_organize");
  assert.ok(assistant, "助手端缺少 governance_organize");
  assert.deepEqual(assistant.parameters, commander.parameters, "两端交给 Pi 的参数定义必须一致");

  const intents = (commander.parameters as {
    properties: {
      intents: {
        minItems?: number;
        items: { anyOf: Array<{ properties: Record<string, unknown>; additionalProperties?: boolean }> };
      };
    };
  }).properties.intents;
  assert.equal(intents.minItems, 1, "组织意图数组必须非空");
  const variants = intents.items.anyOf;
  assert.equal(variants.length, 3);
  assert.deepEqual(
    variants.map((variant) => Object.keys(variant.properties).sort()),
    [
      ["kind", "prefabId", "purpose", "ref"],
      ["from", "inPort", "kind", "outPort", "to"],
      ["inputBindings", "kind", "ref"],
    ],
    "模型侧定义必须保留 create / wire / configure 三种字段集",
  );
  assert.ok(variants.every((variant) => variant.additionalProperties === false),
    "每种意图都必须拒绝额外字段");

  // 真实 Pi 工具适配层（prepareArguments）逐类保留三种字段集。
  const materials = [
    { kind: "create", ref: "helper", prefabId: "builtin:reader", purpose: "并行核验" },
    { kind: "wire", from: "m-wA", outPort: "required", to: "helper", inPort: "in" },
    { kind: "configure", ref: "helper", inputBindings: { label: "helper" } },
  ];
  const prepared = commander.prepareArguments!({ intents: materials }) as { intents: unknown[] };
  assert.deepEqual(prepared.intents, materials);
});

test("T10 指挥官装配工具：三类合法意图逐类成功；空批、额外字段、重复 ref、非字符串绑定、越权能力逐类拒绝且图修订不变", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g16-t10-"));
  cleanup(t, ws);
  const graphId = "t10_graph";
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: graphId, name: graphId, version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {},
  };
  graph.nodes.A = {
    uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
    overrides: { authority: { role: "commander", commanderId: "A", level: 1 } },
  };
  graph.nodes.wA = {
    uid: "wA", primitive: "worker", prefabId: "builtin:reader", lifecycle: "active", execMode: "active",
    overrides: { label: "wA", authority: { role: "worker", ownerCommanderId: "A" }, tools: [],
      toolMode: "none", snapshotBeforeRun: false },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() { return { content: `ok ${node.uid}` }; },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  const t10Domain: G.Domain = { rootGraphId: graphId, branchId: "main" };
  try {
    const team = await daemon.teams.forDomain(t10Domain);
    team.issue(
      "t10-root", "fixture", "A", "组织三类意图", [{ id: "proof", text: "证据" }],
      { costMicros: 1000, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 2, maxIdleTurns: 6 },
      Date.now() + 120_000,
      { allowedPrefabIds: ["builtin:reader"], allowCreation: true, allowDelegation: true, humanFinalReview: false },
    );
    const store = new GraphPackageStore(ws);
    const before = store.getRevisionInfo(graphId)!;
    let receipt: G.Receipt | undefined;
    let rejected = 0;
    await team.dispatch(async (turn) => {
      if (turn.ctx.actor.kind !== "commander" || turn.ctx.actor.nodeUid !== "A") return;
      const toolset = createGovernanceTools({ port: turn.port, ctx: turn.ctx, inbox: [] });
      const organize = tool(toolset, "organizeScope");
      const workerRef = turn.members.find((member) => member.key.nodeUid === "wA")!.memberRef;
      const legal = [
        { kind: "create", ref: "helper", prefabId: "builtin:reader", purpose: "并行核验" },
        { kind: "wire", from: workerRef, outPort: "required", to: "helper", inPort: "in" },
        { kind: "configure", ref: "helper", inputBindings: { label: "helper" } },
      ];

      await assert.rejects(
        callTool(organize, { intents: [] }),
        /intents 至少需要 1 项；请提交非空数组/,
        "空批必须拒绝并指出位置与改正方式",
      );
      rejected += 1;
      await assert.rejects(
        callTool(organize, { intents: [{ ...legal[0], extra: true }] }),
        /intents\[0\] 包含未支持字段「extra」.*请按工具定义修改/,
        "额外字段必须拒绝并指出条目位置",
      );
      rejected += 1;
      await assert.rejects(
        callTool(organize, { intents: [legal[0], legal[0]] }),
        /intents\[1\]\.ref 重复.*请为每个新节点使用唯一临时名/,
        "重复临时 ref 必须拒绝并给出改正方式",
      );
      rejected += 1;
      await assert.rejects(
        callTool(organize, {
          intents: [{ kind: "configure", ref: "helper", inputBindings: { label: 1 } }],
        }),
        /intents\[0\]\.inputBindings\.label 必须是字符串/,
        "非字符串绑定必须拒绝并指出条目位置",
      );
      rejected += 1;
      await assert.rejects(
        callTool(organize, {
          intents: [{ kind: "create", ref: "bad", prefabId: "builtin:engineer", purpose: "越权" }],
        }),
        /intents\[0\]\.prefabId「builtin:engineer」未获准用于本任务.*请先用能力查询/,
        "越权能力必须拒绝并指出条目位置与查询途径",
      );
      rejected += 1;
      assert.deepEqual(store.getRevisionInfo(graphId), before, "拒绝批次不得改变图修订");

      receipt = (await callTool(organize, { intents: legal })) as G.Receipt;
    });
    assert.equal(rejected, 5);
    assert.equal(receipt?.outcome, "pending");
    for (let round = 0; round < 50; round += 1) {
      if (store.loadTopology(graphId)?.nodes["n_helper"] !== undefined) break;
      await team.dispatch(async () => {});
    }
    const after = store.loadTopology(graphId)!;
    assert.ok(after.nodes["n_helper"], "create 意图必须落图");
    assert.equal(after.nodes["n_helper"]!.overrides.label, "helper", "configure 意图必须落图");
    assert.ok(
      Object.values(after.edges).some((edge) => edge.from === "wA" && edge.to === "n_helper"),
      "wire 意图必须落图",
    );
    assert.notDeepEqual(store.getRevisionInfo(graphId), before, "合法批次必须推进图修订");
  } finally {
    await daemon.close();
  }
});

test("G23 默认无预算：issueOrder 的 limits 可整体省略或只给部分结构上限，端口原样收到", async () => {
  const base = writeArgs("issueOrder");
  delete base.limits;

  const omitted = makeToolset();
  await callTool(tool(omitted.toolset, "issueOrder"), structuredClone(base));
  assert.equal(omitted.fake.calls.length, 1);
  assert.equal(omitted.fake.calls[0]!.args[3], undefined, "省略 limits 必须原样交给宿主补齐");

  const partial = makeToolset();
  await callTool(tool(partial.toolset, "issueOrder"), {
    ...structuredClone(base),
    limits: { maxNodes: 3 },
  });
  assert.deepEqual(partial.fake.calls[0]!.args[3], { maxNodes: 3 }, "部分 limits 不得被本地补全");

  const schema = tool(makeToolset().toolset, "issueOrder").parameters as {
    required?: string[];
    properties: {
      limits: { required?: string[]; properties: Record<string, unknown> };
    };
  };
  assert.ok(!(schema.required ?? []).includes("limits"), "limits 必须整体可选");
  assert.ok(schema.properties.limits, "缺少 limits schema");
  assert.ok(!(schema.properties.limits.required ?? []).includes("costMicros"), "costMicros 必须可选");
  for (const key of ["costMicros", "maxNodes", "maxDepth", "parallelism", "maxAttempts", "maxIdleTurns"]) {
    assert.ok(key in schema.properties.limits.properties, `limits 缺少 ${key}`);
  }
});

test("G23 无收敛守卫文案：计划/组织/报告说明不再按 expected 覆盖封锁或自动作废", () => {
  const { toolset } = makeToolset();
  const docs = ["updatePlan", "organizeScope", "report"]
    .map((name) => (tool(toolset, name) as { description?: string }).description ?? "")
    .join("\n");
  assert.doesNotMatch(docs, /fully covered|no final report is active|frozen criteria are/i);
  assert.doesNotMatch(docs, /收敛守卫|自动作废/);
  assert.match(docs, /remove|omit|unfinished/i);
});

test("每回合只允许一次写入：第二次写入被拒绝，只读工具仍可用", async () => {
  const { fake, toolset } = makeToolset();
  await callTool(tool(toolset, "updatePlan"), writeArgs("updatePlan"));
  await assert.rejects(
    callTool(tool(toolset, "report"), writeArgs("report")),
    /每回合只允许一次写入/,
  );
  assert.equal(fake.calls.length, 1);
  assert.equal(toolset.wrote, true);

  // 只读工具不受写入额度影响。
  await callTool(tool(toolset, "inspectScope"), {});
  assert.equal(fake.calls.length, 2);
});

test("并发写入只能成功一个，另一个在执行中被拒绝", async () => {
  const { fake, toolset } = makeToolset();
  const results = await Promise.allSettled([
    callTool(tool(toolset, "updatePlan"), writeArgs("updatePlan")),
    callTool(tool(toolset, "runStep"), writeArgs("runStep")),
  ]);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.match((rejected[0]!.reason as Error).message, /已有写入正在执行/);
  assert.equal(fake.calls.length, 1);
});

test("回合结束与租约变化：旧工具立即失败，端口 verify 的回合不符原样上报", async () => {
  let released = 0;
  const { fake, toolset } = makeToolset({ release: () => void (released += 1) });
  await toolset.close();
  await toolset.close();
  assert.equal(released, 1, "release 只调用一次");
  assert.equal(toolset.closed, true);

  await assert.rejects(
    callTool(tool(toolset, "inspectScope"), {}),
    /本回合已结束/,
    "只读工具也不得跨回合重放",
  );
  await assert.rejects(
    callTool(tool(toolset, "report"), writeArgs("report")),
    /本回合已结束/,
  );
  assert.equal(fake.calls.length, 0);

  // 租约推进后，旧工具绑定的 TurnContext 与端口当前回合不符。
  const stale = new FakePort(turnCtx);
  const staleSet = createGovernanceTools({ port: stale, ctx: turnCtx, inbox });
  stale.expected = { ...turnCtx, lease: turnCtx.lease + 1 };
  await assert.rejects(
    callTool(tool(staleSet, "inspectScope"), {}),
    /工具调用与当前回合不符/,
  );
  await assert.rejects(
    callTool(tool(staleSet, "report"), writeArgs("report")),
    /工具调用与当前回合不符/,
  );
  assert.equal(stale.calls.length, 0);
  assert.equal(staleSet.wrote, false, "端口拒绝不应消耗本回合写入额度");

  const nextTurnCtx = { ...turnCtx, lease: turnCtx.lease + 1 };
  const next = createGovernanceTools({ port: stale, ctx: nextTurnCtx, inbox });
  await callTool(tool(next, "report"), writeArgs("report"));
  assert.equal(stale.calls.length, 1);
  assert.equal(stale.calls[0]!.ctx.lease, nextTurnCtx.lease);
});

test("端口拒绝（越权决定申请）原样上报且不消耗写入额度；修正后可在同回合重试", async () => {
  const fake = new FakePort(turnCtx);
  fake.denyResolve = true;
  const toolset = createGovernanceTools({ port: fake, ctx: turnCtx, inbox });
  await assert.rejects(
    callTool(tool(toolset, "resolveRequest"), writeArgs("resolveRequest")),
    /无权决定该申请/,
  );
  assert.equal(fake.calls.length, 0);
  assert.equal(toolset.wrote, false);

  fake.denyResolve = false;
  await callTool(tool(toolset, "resolveRequest"), writeArgs("resolveRequest"));
  assert.equal(fake.calls.length, 1);
  assert.equal(toolset.wrote, true);
});

test("宿主上下文不完整或收件箱无效时，工具集构造直接失败", () => {
  assert.throws(
    () =>
      createGovernanceTools({
        port: new FakePort(turnCtx),
        ctx: { ...turnCtx, orderId: "" },
        inbox,
      }),
    /orderId 不能为空/,
  );
  assert.throws(
    () =>
      createGovernanceTools({
        port: new FakePort(turnCtx),
        ctx: turnCtx,
        inbox: ["dup", "dup"],
      }),
    /重复/,
  );
  assert.throws(
    () =>
      createGovernanceTools({
        port: new FakePort(turnCtx),
        ctx: { ...turnCtx, actor: { ...actor, nodeUid: "" } },
        inbox,
      }),
    /nodeUid 不能为空/,
  );
});

// ── PiNodeExecutorV2 会话隔离 ─────────────────────────────

const BASE_CONFIG: NodeConfig = {
  label: "n",
  persona: "P",
  toolMode: "none",
  tools: [],
  references: [],
  outputContract: { mode: "text" },
  joinPolicy: "AND",
  retry: { maxAttempts: 1, backoffMs: 0, retryOn: [] },
  blackboardReads: [],
  blackboardWrites: [],
  workspaceIsolation: "shared",
  snapshotBeforeRun: false,
};

function planNode(uid: string, patch: Partial<NodeConfig> = {}): CompiledNodePlan {
  return {
    uid,
    primitive: "worker",
    execMode: "active",
    config: { ...BASE_CONFIG, ...patch },
    configHash: "h",
    incoming: [],
    outgoing: [],
    barrierIncoming: [],
    rejectIncoming: [],
    rejectOutgoing: [],
    errorOutgoing: [],
    conditionalOutgoing: {},
  };
}

function execCtx(workspaceDir: string): ExecutorCreateContextV2 {
  return { workspaceDir, graphId: "g", runId: "r", branchId: "b" };
}

function nodeReq(node: CompiledNodePlan, cwd: string, input = "继续"): NodeRequestV2 {
  return { node, input, entry: 1, blackboardSlice: {}, cwd };
}

class FakeSession implements PiSessionLike {
  readonly kinds: ("prompt" | "message")[] = [];
  readonly texts: string[] = [];
  disposed = false;
  readonly args: PiSessionCreateArgs;
  private readonly reply: string;

  constructor(args: PiSessionCreateArgs, reply: string) {
    this.args = args;
    this.reply = reply;
  }

  subscribe(): () => void {
    return () => undefined;
  }

  async prompt(text: string): Promise<void> {
    this.kinds.push("prompt");
    this.texts.push(text);
  }

  async sendUserMessage(text: string): Promise<void> {
    this.kinds.push("message");
    this.texts.push(text);
  }

  async abort(): Promise<void> {}

  dispose(): void {
    this.disposed = true;
  }

  getLastAssistantText(): string | undefined {
    return this.reply;
  }

  getSessionStats(): {
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
    cost: number;
  } {
    return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
  }

  getActiveToolNames(): string[] {
    return this.args.tools;
  }

  refreshContext(): void {}
}

test("PiNodeExecutorV2：指挥官治理回合使用新会话/新工具，旧 <commander_state>、旧 plan 与旧 TurnContext 不进入下一回合", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g16-exec-"));
  cleanup(t, ws);
  const sessionDir = join(
    ws,
    ".calcite",
    "graphs",
    "g",
    "archive",
    "branches",
    "b",
    "slots",
    "C-01",
    "session",
  );
  mkdirSync(sessionDir, { recursive: true });
  const stateFile = join(sessionDir, "commander-state.json");
  const legacyState = JSON.stringify({
    currentOrder: "OLD-ORDER",
    goals: [{ id: "G0", title: "OLD-GOAL", status: "pending" }],
    plan: "OLD-PLAN-MARKER",
    report: "OLD-REPORT",
    status: "executing",
  });
  writeFileSync(stateFile, legacyState, "utf8");

  const node = planNode("C-01", {
    authority: { role: "commander", commanderId: "C-01", level: 1 },
  });
  const created: { args: PiSessionCreateArgs; session: FakeSession }[] = [];
  const ports: FakePort[] = [];
  let providerCalls = 0;
  let secondTurnReceipt: G.Receipt | undefined;

  const ex = new PiNodeExecutorV2({
    node,
    ctx: execCtx(ws),
    sessionFactory: async (args) => {
      const reply =
        providerCalls === 1
          ? [
              "第一回合完成",
              "<commander_state>",
              JSON.stringify({ plan: "MODEL-OLD-PLAN", status: "executing" }),
              "</commander_state>",
            ].join("\n")
          : "第二回合完成";
      const session = new FakeSession(args, reply);
      created.push({ args, session });
      if (providerCalls === 2) {
        // 新回合的工具必须在回合内可用；回合结束后才失效。
        const update = args.customTools.find((entry) => entry.name === "updatePlan");
        assert.ok(update, "第二回合必须挂载 updatePlan");
        secondTurnReceipt = (await callTool(update, writeArgs("updatePlan"))) as G.Receipt;
      }
      return session;
    },
    governanceTurn: () => {
      providerCalls += 1;
      const ctx: G.TurnContext = { ...turnCtx, orderId: "order-root", lease: providerCalls };
      const port = new FakePort(ctx);
      ports.push(port);
      return {
        port,
        ctx,
        inbox: [`msg-${providerCalls}`],
        childReports: [{
          orderId: "child-a", reportId: "report-A", attempt: 1, status: "awaiting_review",
          objective: "verify", criteria: [{id: "c2", text: "review files"}],
          proofs: [{ criterionId: "c2", ref: "artifact", negativeClaimHint: {
            claim: "private-detailed-claim", observedAt: "t1", acceptanceAt: "t2",
            changed: true, current: {exists: true},
          }}],
        }],
        teamBrief: {
          issuer: "parent-A", mode: "proposal", creation: false, delegation: true,
          deadlineMs: 10_000, parallelism: 3, active: 1, queued: 1, localFree: 0,
          writeBlocked: true,
          members: [{ uid: "reader-X", role: "worker", prefab: "reader", label: "前端审查", busy: true }],
        },
        // G23：当前任务由宿主快照注入提示，不要求模型先调用 inspectScope。
        snapshot: {
          handoff: {revision:1,attempt:1,note:{strategy:"先并行再汇总",next:"核对两侧证据"}},
          order: {
            id: ctx.orderId,
            issuer: actor,
            assignee: actor,
            attempt: ctx.attempt,
            revision: ctx.revision,
            mode: "bounded",
            policyRevision: 1,
            objective: "治理回合当前任务标记",
            criteria: [{ id: "c1", text: "必须保留任务标准" }],
            limits: { costMicros: 100, maxNodes: 4, maxDepth: 2, parallelism: 1, maxAttempts: 1, maxIdleTurns: 2 },
            deadlineMs: 10_000,
            status: "running",
          },
          goals: [{ id: "g1", title: "检查", status: "active" }],
          steps: [],
        },
        messages: [{
          id: `msg-${providerCalls}`,
          from: actor,
          to: actor,
          orderId: ctx.orderId,
          attempt: ctx.attempt,
          idempotencyKey: `m-${providerCalls}`,
          payload: { kind: "run", runId: "run-1", actionId: "a-1" },
        }],
        artifacts: [{ runId: "run-1", nodeUid: "w-1", entry: 1, status: "completed",
          digest: "0".repeat(64), path: ".calcite/artifacts/run-1.md", bytes: 10, head: "证据" }],
      };
    },
  });

  const first = await ex.execute(nodeReq(node, ws));
  assert.equal(first.error, undefined);
  assert.equal(created.length, 1, "第一回合应新建会话");
  const firstArgs = created[0]!.args;
  assert.equal(firstArgs.fresh, true);
  assert.ok(firstArgs.tools.includes("inspectScope"));
  assert.ok(firstArgs.tools.includes("updatePlan"));
  const firstPrompt = firstArgs.resourceLoader.getSystemPrompt() ?? "";
  assert.match(firstPrompt, /治理工具回合/);
  assert.doesNotMatch(firstPrompt, /<commander_state>\s*\{/);
  assert.doesNotMatch(firstPrompt, /OLD-PLAN-MARKER/);
  assert.doesNotMatch(firstPrompt, /OLD-ORDER/);
  // G23 渐进披露：当前任务直接进提示；常用工具与可展开入口保留；不复制完整工具清单。
  assert.match(firstPrompt, /### 当前任务/);
  assert.match(firstPrompt, /治理回合当前任务标记/);
  assert.match(firstPrompt, /向parent-A交付/);
  assert.match(firstPrompt, /待验收子报告：report-A.*差异：c2/);
  assert.doesNotMatch(firstPrompt, /private-detailed-claim/);
  assert.match(firstPrompt, /新建成员：未授权.*委派子单：允许.*改图需审批/);
  assert.match(firstPrompt, /reader-X（reader，有在办任务）/);
  assert.match(firstPrompt, /前端审查/);
  assert.match(firstPrompt, /按需选派直属成员/);
  assert.match(firstPrompt, /先并行再汇总/);
  assert.match(firstPrompt, /核对两侧证据/);
  assert.match(firstPrompt, /本地余量 0.*写锁.*模型服务余量未知/);
  assert.match(firstPrompt, /c1 必须保留任务标准/);
  assert.match(firstPrompt, /msg-1\(run\)/);
  assert.match(firstPrompt, /run-1\[completed\]/);
  assert.match(firstPrompt, /可展开入口/);
  assert.match(firstPrompt, /常用工具/);
  assert.match(firstPrompt, /inspectScope/);
  assert.match(firstPrompt, /listCapabilities/);
  assert.match(firstPrompt, /验收子报告前逐条核对冻结标准与证据/);
  assert.match(firstPrompt, /inspectScope\.childReports/);
  assert.match(firstPrompt, /evidenceHint/);
  assert.match(firstPrompt, /不得仅因报告结构完整就 accept/);
  assert.doesNotMatch(firstPrompt, /### 可用工具/);
  assert.doesNotMatch(firstPrompt, /next mandatory|先调用 inspectScope|复用优先|先建工作节点/);
  assert.doesNotMatch(firstPrompt, /"goals"|"steps"/, "当前任务摘要不得预填计划");

  const firstTools = new Map(firstArgs.customTools.map((entry) => [entry.name, entry]));
  const firstInspect = firstTools.get("inspectScope");
  assert.ok(firstInspect, "第一回合必须挂载 inspectScope");
  await assert.rejects(
    callTool(firstInspect, {}),
    /本回合已结束/,
    "回合结束后旧工具对象必须失效",
  );
  assert.equal(created[0]!.session.disposed, true, "治理会话回合结束即丢弃");
  assert.equal(
    readFileSync(stateFile, "utf8"),
    legacyState,
    "治理回合不得把模型文本写回 commander-state.json",
  );

  const second = await ex.execute(
    nodeReq(
      node,
      ws,
      [
        "上游反馈：继续",
        "<commander_state>",
        JSON.stringify({ plan: "MODEL-OLD-PLAN", status: "executing" }),
        "</commander_state>",
        "<state>",
        JSON.stringify({ plan: "MODEL-OLD-PLAN" }),
        "</state>",
        "请推进下一项",
      ].join("\n"),
    ),
  );
  assert.equal(second.error, undefined);
  assert.equal(created.length, 2, "第二回合必须重新建会话");
  const secondArgs = created[1]!.args;
  assert.equal(secondArgs.fresh, true);
  assert.notEqual(created[0]!.session, created[1]!.session);
  assert.notEqual(secondArgs.tools, firstArgs.tools);
  const secondPrompt = secondArgs.resourceLoader.getSystemPrompt() ?? "";
  assert.match(secondPrompt, /治理工具回合/);
  assert.doesNotMatch(secondPrompt, /<commander_state>\s*\{/);
  assert.doesNotMatch(secondPrompt, /OLD-PLAN-MARKER/);
  assert.doesNotMatch(secondPrompt, /MODEL-OLD-PLAN/);
  assert.doesNotMatch(secondPrompt, /OLD-ORDER/);

  // 上游反馈边带回的旧状态块也必须在本回合输入里剥掉。
  const secondTurnText = created[1]!.session.texts[0] ?? "";
  assert.match(secondTurnText, /请推进下一项/);
  assert.doesNotMatch(secondTurnText, /MODEL-OLD-PLAN/);
  assert.doesNotMatch(secondTurnText, /<commander_state>|<state>/);

  const secondTools = new Map(secondArgs.customTools.map((entry) => [entry.name, entry]));
  const secondUpdate = secondTools.get("updatePlan");
  const firstUpdate = firstTools.get("updatePlan");
  assert.ok(firstUpdate && secondUpdate);
  assert.notEqual(firstUpdate, secondUpdate, "工具对象必须每回合重建");
  await assert.rejects(callTool(firstUpdate, writeArgs("updatePlan")), /本回合已结束/);

  // 新回合工具在回合内绑定新 TurnContext（lease=2）并成功写入；旧端口一次都没被调用。
  assert.equal(secondTurnReceipt?.orderId, "order-root");
  assert.equal(ports[0]!.calls.length, 0);
  assert.equal(ports[1]!.calls.length, 1);
  assert.equal(ports[1]!.calls[0]!.ctx.lease, 2);
  assert.equal(providerCalls, 2);
  await ex.dispose();
});

test("PiNodeExecutorV2：非指挥官节点不调用治理端口、不挂治理工具且保持会话复用", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g16-worker-"));
  cleanup(t, ws);
  const node = planNode("w-1");
  const created: { args: PiSessionCreateArgs; session: FakeSession }[] = [];
  let providerCalls = 0;

  const ex = new PiNodeExecutorV2({
    node,
    ctx: execCtx(ws),
    sessionFactory: async (args) => {
      const session = new FakeSession(args, "worker done");
      created.push({ args, session });
      return session;
    },
    governanceTurn: () => {
      providerCalls += 1;
      return undefined;
    },
  });

  const first = await ex.execute(nodeReq(node, ws));
  const second = await ex.execute(nodeReq(node, ws));
  assert.equal(first.error, undefined);
  assert.equal(second.error, undefined);
  assert.equal(providerCalls, 0, "非指挥官不得进入治理回合");
  assert.equal(created.length, 1, "非指挥官保持会话复用");
  assert.deepEqual(created[0]!.session.kinds, ["prompt", "message"]);
  assert.equal(created[0]!.args.tools.includes("updatePlan"), false);
  assert.doesNotMatch(created[0]!.args.resourceLoader.getSystemPrompt() ?? "", /治理工具回合/);
  await ex.dispose();
});

test("P0 治理回合强制只读装配：bash/powershell 等写/执行工具不可见，白名单由治理工具集合反向驱动", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g16-readonly-"));
  cleanup(t, ws);
  // 故意使用 builtin:commander 的默认 readwrite 配置，并额外声明执行类工具。
  const node = planNode("C-01", {
    authority: { role: "commander", commanderId: "C-01", level: 1 },
    toolMode: "readwrite",
    tools: ["read", "write", "edit", "bash", "powershell", "office_parse"],
  });
  let created: PiSessionCreateArgs | undefined;
  const ex = new PiNodeExecutorV2({
    node,
    ctx: execCtx(ws),
    sessionFactory: async (args) => {
      created = args;
      return new FakeSession(args, "治理回合完成");
    },
    governanceTurn: () => ({ port: new FakePort(turnCtx), ctx: turnCtx, inbox }),
  });

  const result = await ex.execute(nodeReq(node, ws));
  assert.equal(result.error, undefined);
  assert.ok(created, "治理回合必须创建会话");

  const tools = created!.tools;
  for (const forbidden of ["write", "edit", "bash", "powershell", "office_parse"]) {
    assert.ok(!tools.includes(forbidden), `治理回合不得挂载 ${forbidden}`);
  }
  assert.ok(tools.includes("read"), "治理回合仍保留纯只读内置工具");
  for (const name of GOVERNANCE_TOOL_NAMES) {
    assert.ok(tools.includes(name), `治理回合必须挂载治理工具 ${name}`);
  }
  // customTools 也必须只包含治理工具，不能夹带任何写/执行工具。
  assert.deepEqual(
    created!.customTools.map((entry) => entry.name).sort(),
    [...GOVERNANCE_TOOL_NAMES].sort(),
  );

  // 即使把治理回合的白名单交给 pi 内置工具装配器，也绝不会构造出 bash/powershell。
  const confined = createConfinedPiTools(
    ws,
    tools,
    new PathSandbox({ cwd: ws, allowWrite: false }),
  );
  assert.ok(!confined.some((entry) => entry.name === "bash"), "bash 不得被装配");
  assert.ok(!confined.some((entry) => entry.name === "powershell"), "powershell 不得被装配");
  assert.ok(confined.some((entry) => entry.name === "read"), "只读工具仍应装配");

  // 反向驱动：只读白名单只保留纯读取内置工具，声明了 write/bash 也不会泄漏。
  const reversed = resolveGovernanceTurnToolWhitelist(
    GOVERNANCE_TOOL_NAMES,
    { toolMode: "readwrite", tools: ["write", "bash", "powershell"] },
    "worker",
  );
  assert.deepEqual([...reversed].sort(), [...GOVERNANCE_TOOL_NAMES].sort());
  await ex.dispose();
});

test("G23 治理回合知识入口只读：vault/kb 只挂发现与阅读工具，写回/执行工具与声明一致", async (t) => {
  const ws = mkdtempSync(join(tmpdir(), "calcite-g16-kb-"));
  cleanup(t, ws);
  const node = planNode("C-01", {
    authority: { role: "commander", commanderId: "C-01", level: 1 },
    toolMode: "readwrite",
    tools: ["read", "write", "edit", "bash"],
  });
  let created: PiSessionCreateArgs | undefined;
  const ex = new PiNodeExecutorV2({
    node,
    ctx: execCtx(ws),
    // 工具构造阶段不调用端口方法；执行期仍受各自 readOnly 过滤。
    vault: {} as never,
    knowledgeLibrary: {} as never,
    sessionFactory: async (args) => {
      created = args;
      return new FakeSession(args, "治理回合完成");
    },
    governanceTurn: () => ({ port: new FakePort(turnCtx), ctx: turnCtx, inbox }),
  });

  const result = await ex.execute(nodeReq(node, ws));
  assert.equal(result.error, undefined);
  assert.ok(created, "治理回合必须创建会话");
  const custom = created!.customTools.map((entry) => entry.name);
  for (const name of ["vault_tree", "vault_search", "vault_outline", "vault_read",
    "kb_catalog", "kb_open_book", "kb_search", "kb_read_entry"]) {
    assert.ok(custom.includes(name), `治理回合缺少只读知识入口 ${name}`);
    assert.ok(created!.tools.includes(name), `知识入口 ${name} 必须进入最终白名单`);
  }
  for (const name of ["vault_write", "vault_append", "vault_kv_set", "kb_record",
    "kb_click_anchor", "kb_run_recipe", "write", "edit", "bash"]) {
    assert.ok(!custom.includes(name), `治理回合不得挂载 ${name}`);
    assert.ok(!created!.tools.includes(name), `治理回合白名单不得包含 ${name}`);
  }
  const prompt = created!.resourceLoader.getSystemPrompt() ?? "";
  assert.match(prompt, /全局知识图书馆（只读）/);
  assert.match(prompt, /kb_read_entry/);
  assert.doesNotMatch(prompt, /kb_record|kb_run_recipe/, "提示不得宣称未挂载的写回/执行能力");
  assert.match(prompt, /可展开入口/);
  await ex.dispose();
});
