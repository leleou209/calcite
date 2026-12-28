/**
 * M1 · G17 —— 助手根治理集成测试。
 *
 * 真实链路：AssistantService（助手根）→ AssistantGovernanceHost（openTeam 适配）
 * → team.start / team.dispatch / fixedTeamPort / team.reviewRoot。
 *
 * 覆盖：
 * 1. 开单 → 计划/委派 → 子任务申请 → 助手决定 → 子报告验收 → 根报告 → 用户签收；
 * 2. 治理绑定会话隐藏并拒绝 apply_proposal 等直接写图/执行工具；
 * 3. 解绑后不再领取，重新绑定同一 threadId 续上未决申请；
 * 4. 用户对话优先：治理回合让位且不阻塞聊天；
 * 5. 伪造身份/越权被拒，视图按会话裁剪。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCalciteDaemon, GovernanceRuntime, type CalciteDaemon } from "@calcite/daemon";
import { GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import {
  ASSISTANT_GOVERNANCE_TOOL_NAMES,
  ASSISTANT_TOOL_NAMES,
  ASSISTANT_WRITE_OR_EXEC_TOOLS,
  AssistantService,
  assertAssistantGovernanceAllowlist,
  assertAssistantToolAllowlist,
  buildAssistantGovernanceTools,
  buildAssistantTools,
  InMemoryProposalSink,
  renderAssistantSystemPrompt,
  renderGovernanceBindingPrompt,
  renderGovernanceTurnPrompt,
  scopeGovernanceView,
  type AssistantGovernanceClaim,
  type AssistantGovernanceHost,
  type AssistantGovernanceStartInput,
  type SessionRunner,
} from "@calcite/copilot";
import type {
  CompiledNodePlan,
  ExecutorCreateContextV2,
  Governance as G,
  GraphTopologyDef,
  NodeRequestV2,
} from "@calcite/contract";
import {
  GOVERNANCE_TOOL_NAMES,
  type PiSessionCreateArgs,
  type PiSessionLike,
} from "@calcite/node-agent";
import { AssistantNodeExecutor } from "../../apps/daemon/src/assistant-node-executor.ts";
import { ModelCallLedger } from "../../apps/daemon/src/governance/budget.ts";
import { actionRunId } from "../../apps/daemon/src/governance/managed-run.ts";

const graphId = "gov_assistant";
const domain: G.Domain = { rootGraphId: graphId, branchId: "main" };
const criteria: G.Order["criteria"] = [{ id: "proof", text: "evidence" }];
const limits: G.Limits = {
  costMicros: 1000, maxNodes: 8, maxDepth: 3, parallelism: 2, maxAttempts: 3, maxIdleTurns: 6,
};
const policy: Omit<G.Policy, "revision"> = {
  allowedPrefabIds: ["builtin:reader"], allowCreation: true, allowDelegation: true, humanFinalReview: true,
};

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedGraph(ws: string): void {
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
}

// ── 中央调度替身：真实 daemon 的调度环由 G18/G22 接线，这里按同一语义路由 ──

interface TurnLike {
  ctx: G.TurnContext;
  state: G.OrderWrite;
  members: G.Member[];
  reports: G.Report[];
  children: G.Order[];
  requests: G.RequestRecord[];
  messages: G.Mail[];
  port: G.CommanderPort;
}

interface FakeTool {
  name: string;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: unknown,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<{ content: Array<{ type: string; text?: string }>; details?: unknown }>;
}

interface GovernanceState {
  claim: {
    orderId: string; attempt: number; revision: number; status: string; hold: string | null;
    objective: string; criteria: Array<{ id: string; text: string }>; mode: string; limits: G.Limits;
    deadlineMs: number; assignee: G.Endpoint; issuer: G.Endpoint; goals: G.Goal[]; steps: G.Step[];
    mission?: string[];
  };
  pendingRequests: Array<{
    id: string; revision: number; orderId: string; attempt: number;
    requester: G.Endpoint | "user"; input: { kind: string };
  }>;
  childReports: Array<{
    orderId: string; attempt: number; revision: number;
    report: { id: string; seq: number; attempt: number; summary: string; final: boolean };
    evidence?: {
      criteria: Array<{ id: string; text: string }>;
      proofs: Array<{
        criterionId: string; ref: string;
        artifact?: { excerpt: string; digest: string };
        evidenceHint?: string;
      }>;
    };
  }>;
  rootReports: Array<{
    orderId: string; attempt: number; revision: number;
    report: { id: string; seq: number; attempt: number; summary: string; final: boolean };
  }>;
  children: Array<{
    id: string; status: string; attempt: number; revision: number;
    assignee: G.Endpoint; activeReportId: string | null;
  }>;
  members: Array<{
    memberRef: string; nodeUid: string; chamberPath: string[]; commanderId: string | null;
    incarnation: string; active: boolean;
  }>;
  messages: Array<{ id: string; orderId: string; attempt: number; kind: string }>;
}

function parseGovernanceState(prompt: string): GovernanceState | undefined {
  const begin = "GOVERNANCE_TURN_STATE_BEGIN";
  const end = "GOVERNANCE_TURN_STATE_END";
  const start = prompt.indexOf(begin);
  const stop = prompt.indexOf(end);
  if (start < 0 || stop < 0 || stop <= start) return undefined;
  return JSON.parse(prompt.slice(start + begin.length, stop).trim()) as GovernanceState;
}

function toolText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find((item) => item.type === "text")?.text ?? "";
}

async function callTool(
  tools: FakeTool[],
  name: string,
  callId: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `会话缺少工具 ${name}`);
  const text = toolText(await tool.execute(callId, args, undefined, undefined, {}));
  assert.ok(!text.startsWith("ERROR:"), `${name} 失败：${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

async function callToolError(
  tools: FakeTool[],
  name: string,
  callId: string,
  args: Record<string, unknown>,
): Promise<string> {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `会话缺少工具 ${name}`);
  const text = toolText(await tool.execute(callId, args, undefined, undefined, {}));
  assert.ok(text.startsWith("ERROR:"), `${name} 本应被拒绝，实际：${text}`);
  return text;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type SessionHandler = (tools: FakeTool[], input: string, session: FakeSession) => Promise<string>;

class FakeSession {
  text = "";
  aborted = false;
  private readonly listeners = new Set<(event: unknown) => void>();
  private gate: ReturnType<typeof deferred<void>> | undefined;
  private readonly tools: FakeTool[];
  private readonly handler: SessionHandler;

  constructor(tools: FakeTool[], handler: SessionHandler) {
    this.tools = tools;
    this.handler = handler;
  }

  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getActiveToolNames(): string[] {
    return this.tools.map((tool) => tool.name);
  }

  getLastAssistantText(): string {
    return this.text;
  }

  block(): Promise<void> {
    this.gate = deferred<void>();
    return this.gate.promise;
  }

  async abort(): Promise<void> {
    this.aborted = true;
    this.gate?.reject(new Error("aborted by user"));
  }

  async run(input: string): Promise<void> {
    this.text = await this.handler(this.tools, input, this);
    for (const listener of this.listeners) {
      listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: this.text } });
    }
  }

  async dispose(): Promise<void> {}
}

interface Control {
  onTools?: (toolNames: string[], prompt: string) => void;
  onGovernanceState?: (state: GovernanceState) => void;
  onRootStarted?: (orderId: string) => void;
  /** 覆盖本次开单策略（例如关闭人工终审以验证助手签收闭环）。 */
  policy?: Omit<G.Policy, "revision">;
}

function governanceHandler(control: Control): SessionHandler {
  return async (tools, input) => {
    control.onTools?.(tools.map((tool) => tool.name), input);
    const state = parseGovernanceState(input);
    if (!state) {
      if (input.includes("开成治理根任务")) {
        const started = await callTool(tools, "governance_start", "chat-start", {
          objective: "完成核验任务",
          criteria,
          limits,
          mode: "bounded",
          policy: control.policy ?? policy,
        });
        control.onRootStarted?.(String(started.orderId));
        return `已开单 ${String(started.orderId)}`;
      }
      return "用户回复";
    }
    control.onGovernanceState?.(state);
    await actOnGovernanceState(tools, state);
    return "治理回合完成";
  };
}

async function actOnGovernanceState(tools: FakeTool[], state: GovernanceState): Promise<void> {
  // commander-port 语义：一次写入一回合。只做一个最高优先级的写入后结束本轮。
  if (state.pendingRequests.length > 0) {
    const request = state.pendingRequests[0]!;
    await callTool(tools, "governance_decide", `decide-${request.id}`, {
      requestId: request.id,
      outcome: "approve",
      reason: "同意增额",
    });
    return;
  }
  if (state.childReports.length > 0) {
    const child = state.childReports[0]!;
    // 助手根治理快照必须给验收证据：criterion → proof → 产物摘录/digest。
    assert.ok(child.evidence, "助手治理快照缺少 childReports.evidence");
    assert.ok(child.evidence!.criteria.length > 0, "证据视图缺少冻结 criteria");
    assert.ok(child.evidence!.proofs.length > 0, "证据视图缺少 proofs");
    for (const proof of child.evidence!.proofs) {
      assert.ok(proof.artifact?.excerpt, "proof 缺少产物摘录");
      assert.match(proof.artifact!.digest, /^[0-9a-f]{64}$/, "产物摘录缺少 digest");
    }
    await callTool(tools, "governance_sign", `sign-${child.report.id}`, {
      orderId: child.orderId,
      reportId: child.report.id,
      decision: { kind: "accept" },
    });
    return;
  }
  if (state.rootReports.length > 0) {
    const root = state.rootReports[0]!;
    await callTool(tools, "governance_sign", `sign-root-${root.report.id}`, {
      orderId: root.orderId,
      reportId: root.report.id,
      decision: { kind: "accept" },
    });
    return;
  }
  const claim = state.claim;
  if (claim.assignee.kind !== "assistant" || claim.status !== "running") return;
  if (claim.steps.length === 0) {
    const commander = state.members.find((member) => member.commanderId !== null);
    assert.ok(commander, "助手根缺少直属指挥官");
    await callTool(tools, "governance_plan", "plan-1", {
      goals: [{ id: "g1", title: "完成根目标" }],
      steps: [{
        id: "s1", goalId: "g1", needs: [], expected: "子任务证据", assigneeRef: commander.memberRef,
      }],
    });
    return;
  }
  const ready = claim.steps.find((step) => step.status === "ready" && !step.execution);
  if (ready) {
    const limit = claim.limits;
    await callTool(tools, "governance_delegate", "delegate-1", {
      stepId: ready.id,
      objective: claim.objective,
      criteria: claim.criteria,
      limits: {
        costMicros: Math.min(300, limit.costMicros),
        maxNodes: Math.min(4, limit.maxNodes),
        maxDepth: Math.max(1, Math.min(2, limit.maxDepth - 1)),
        parallelism: 1,
        maxAttempts: Math.min(2, limit.maxAttempts),
        maxIdleTurns: Math.min(4, limit.maxIdleTurns),
      },
    });
    return;
  }
  if (claim.steps.length > 0 &&
      claim.steps.every((step) => step.status === "accepted" || step.status === "void")) {
    const step = claim.steps.find((item) => item.execution?.kind === "child");
    const execution = step?.execution;
    assert.ok(execution?.kind === "child");
    const child = state.children.find((item) => item.id === execution.orderId);
    assert.ok(child?.activeReportId, "缺少已验收子报告引用");
    await callTool(tools, "governance_report", "report-1", {
      final: true,
      summary: "根任务完成",
      proofs: [{ criterionId: claim.criteria[0]!.id, ref: child.activeReportId }],
    });
  }
}

async function commanderTurn(turn: TurnLike): Promise<void> {
  if (turn.ctx.actor.kind !== "commander" || turn.ctx.actor.nodeUid !== "A") return;
  let serial = 0;
  const call = (tool: string): G.ToolCall => ({
    ...turn.ctx,
    actionId: `cmd:${turn.ctx.orderId}:${turn.ctx.lease}:${++serial}:${tool}`,
  });
  const worker = turn.members.find((member) => member.key.nodeUid === "wA");
  if (!worker?.memberRef) return;
  const state = turn.state;
  if (state.steps.length === 0) {
    await turn.port.updatePlan(call("plan"), {
      goals: [{ id: "g", title: "核验" }],
      steps: [{ id: "w1", goalId: "g", needs: [], expected: "证据", assigneeRef: worker.memberRef }],
    });
    return;
  }
  // 一次写入一回合：先申请补充预算，再启动工作步骤。
  const hasBudgetRequest = turn.requests.some((request) =>
    request.orderId === turn.ctx.orderId && request.input.kind === "budget");
  if (!hasBudgetRequest) {
    await turn.port.requestSupport(call("request"), {
      kind: "budget", reason: "需要补充预算", additionalMicros: 200,
    });
    return;
  }
  const review = state.steps.find((step) => step.status === "review");
  if (review?.execution?.kind === "run") {
    await turn.port.reviewStep(call("review"), review.id, review.execution.runId, { kind: "accept" });
    return;
  }
  const ready = state.steps.find((step) => step.status === "ready");
  if (ready) {
    await turn.port.runStep(call("run"), ready.id, { mode: "run_single_node", memberRef: worker.memberRef });
    return;
  }
  const running = state.steps.filter((step) => step.status === "running").map((step) => step.id);
  if (running.length > 0) {
    // 工作步骤仍在运行：用 wait 消费本轮收件并释放会话，避免空转烧掉 idleTurns。
    await turn.port.wait(call("wait"), running, Math.min(state.order.deadlineMs ?? Number.MAX_SAFE_INTEGER, Date.now() + 1_000));
    return;
  }
  const last = state.steps.find((step) => step.execution?.kind === "run");
  if (last?.execution?.kind === "run" && state.steps.every((step) => step.status === "accepted")) {
    await turn.port.report(call("report"), {
      final: true,
      summary: "证据完成",
      proofs: [{ criterionId: state.order.criteria[0]!.id, ref: last.execution.runId }],
    });
  }
}

interface Harness {
  ws: string;
  daemon: CalciteDaemon;
  team: Awaited<ReturnType<CalciteDaemon["teams"]["forDomain"]>>;
  service: AssistantService;
  threadId: string;
  endpoint: G.Endpoint;
  host: AssistantGovernanceHost;
  pump: () => Promise<number>;
  close: () => Promise<void>;
}

async function setup(handler: SessionHandler, capturePrompt?: (prompt: string) => void): Promise<Harness> {
  const ws = tmp("calcite-gov-assistant-");
  seedGraph(ws);
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    // 本测试手动调用 harness.pump：显式关闭中央泵，保证调度所有权唯一。
    governancePump: false,
    executorFactory: {
      async create(node) {
        return {
          nodeUid: node.uid,
          async execute() {
            return { content: `evidence ${node.uid}` };
          },
          refresh() {},
          async reset() {},
          dispose() {},
        };
      },
    },
  });
  const team = await daemon.teams.forDomain(domain);
  const store = new GraphPackageStore(ws);
  const prefabs = new PrefabRegistry({ workspaceDir: ws });
  prefabs.loadAll();
  const service = new AssistantService({
    workspaceDir: ws,
    store,
    prefabs,
    sessionRunner: {
      async createSession(deps) {
        capturePrompt?.(deps.systemPrompt ?? "");
        return new FakeSession(deps.tools as unknown as FakeTool[], handler) as never;
      },
    } satisfies SessionRunner,
    governance: {
      host: ({ threadId }) => makeHost(team, threadId, commanderTurn),
      autoSchedule: false,
      maxTurnsPerWake: 4,
      turnTimeoutMs: 5_000,
    },
    now: () => Date.now(),
  });
  const thread = service.createThread(graphId, "治理助手");
  const host = makeHost(team, thread.threadId, commanderTurn);
  service.bindGovernance(thread.threadId, host);
  const pump = async (): Promise<number> => team.dispatch(async (turn) => {
    if (turn.ctx.actor.kind === "assistant" && turn.ctx.actor.threadId === thread.threadId) {
      await service.handleGovernanceTurn(thread.threadId, toClaim(turn));
      return;
    }
    await commanderTurn(turn);
  });
  return {
    ws,
    daemon,
    team,
    service,
    threadId: thread.threadId,
    endpoint: host.endpoint,
    host,
    pump,
    close: async () => {
      await daemon.close();
      rmSync(ws, { recursive: true, force: true });
    },
  };
}

function toClaim(turn: TurnLike): AssistantGovernanceClaim {
  let serial = 0;
  return {
    ctx: turn.ctx,
    state: turn.state,
    members: turn.members,
    reports: turn.reports,
    children: turn.children,
    requests: turn.requests,
    messages: turn.messages,
    port: turn.port,
    actionId: (tool, callId) => `gov:${turn.ctx.orderId}:${turn.ctx.lease}:${++serial}:${tool}:${callId}`,
  };
}

function makeHost(
  team: Awaited<ReturnType<CalciteDaemon["teams"]["forDomain"]>>,
  threadId: string,
  other?: (turn: TurnLike) => Promise<void> | void,
): AssistantGovernanceHost {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId };
  return {
    domain: { ...domain },
    endpoint,
    start: (input: AssistantGovernanceStartInput) => team.start(threadId, input),
    view: (input) => team.view(input ?? {}),
    reviewRoot: (ruling) => team.reviewRoot(endpoint, ruling),
    authorizeStart: (candidate) => {
      const allowed = new Set(["builtin:reader", "builtin:commander"]);
      if (candidate.allowedPrefabIds.some((id) => !allowed.has(id))) {
        throw new Error("开单策略超出宿主允许范围");
      }
    },
    dispatch: async (handler) => {
      let claimed = 0;
      let handled = 0;
      await team.dispatch(async (turn) => {
        claimed++;
        if (turn.ctx.actor.kind === "assistant" && turn.ctx.actor.threadId === threadId) {
          handled++;
          await handler(toClaim(turn));
          return;
        }
        // 测试宿主承担中央调度：其他端点的回合也在此推进，避免助手泵空转。
        if (other) await other(turn);
      });
      return { claimed, handled };
    },
  };
}

async function pumpUntil(
  harness: Harness,
  predicate: () => boolean,
  label: string,
  maxTurns = 160,
): Promise<void> {
  for (let turn = 0; turn < maxTurns; turn++) {
    if (predicate()) return;
    const claimed = await harness.pump();
    if (!claimed) await delay(10);
  }
  assert.fail(`治理流程未收敛：${label}`);
}

function onlyRoot(team: Awaited<ReturnType<CalciteDaemon["teams"]["forDomain"]>>): G.Order {
  const roots = [...team.snapshot().orders.values()].map((write) => write.order)
    .filter((order) => !order.parent);
  assert.equal(roots.length, 1, "应只有一个根任务");
  return roots[0]!;
}

async function driveToPendingBudget(harness: Harness): Promise<{ rootId: string; requestId: string }> {
  // 开单：通过一次真实聊天回合调用 governance_start（由会话 handler 决定）。
  await harness.service.sendMessage(graphId, harness.threadId, "请把目标开成治理根任务：完成核验。", {});
  const rootId = onlyRoot(harness.team).id;
  await pumpUntil(harness, () => [...harness.team.snapshot().requests.values()]
    .some((request) => request.state === "pending"), "等待子任务预算申请");
  const pending = [...harness.team.snapshot().requests.values()]
    .find((request) => request.state === "pending");
  assert.ok(pending, "缺少待决预算申请");
  return { rootId, requestId: pending.id };
}

// ── 用例 ──

test("助手根闭环：开单 → 子任务申请/决定 → 子报告验收 → 根报告 → 用户签收；治理绑定后旧写入口不可见", async () => {
  const sessionTools: string[][] = [];
  let governanceToolsSeen: string[] = [];
  const prompts: string[] = [];
  let planObserved = false;
  const handler = governanceHandler({
    // 人工终审的签收限制由专门的回归覆盖；本测试验证助手正常签收闭环。
    policy: { ...policy, humanFinalReview: false },
    onTools: (names, prompt) => {
      sessionTools.push(names);
      if (parseGovernanceState(prompt)) governanceToolsSeen = names;
    },
    onGovernanceState: (state) => {
      if (state.claim.steps.length > 0) planObserved = true;
    },
  });
  const harness = await setup(handler, prompt => prompts.push(prompt));
  const chats: string[] = [];
  try {
    // 开单：聊天回合只暴露 start/view，且不暴露任何直接写图/执行工具。
    const chat = await harness.service.sendMessage(
      graphId,
      harness.threadId,
      "请把目标开成治理根任务：完成核验。",
      { onEvent: (event) => chats.push(event.type) },
    );
    assert.ok(chat.message?.content.includes("已开单"));
    const chatTools = sessionTools.at(0)!;
    assert.match(prompts[0]!, /直接答复/);
    assert.match(prompts[0]!, /独立复核.*governance_start/);
    assert.doesNotMatch(prompts[0]!, /已绑定治理根任务|governance_organize|arrange_layout/);
    for (const name of ["vault_search", "kb_search"]) {
      assert.equal(prompts[0]!.includes(name), chatTools.includes(name));
    }
    assert.ok(chatTools.includes("governance_start"));
    assert.ok(chatTools.includes("governance_view"));
    assert.ok(!chatTools.includes("governance_decide"), "聊天回合不得暴露决定工具");
    for (const blocked of ASSISTANT_WRITE_OR_EXEC_TOOLS) {
      assert.ok(!chatTools.includes(blocked), `治理绑定后 ${blocked} 不得暴露`);
    }
    assert.ok(!chatTools.includes("apply_proposal"));
    assert.ok(!chatTools.includes("submit_proposal"), "治理绑定后 submit_proposal 不得暴露（会绕过治理端口）");

    const root = onlyRoot(harness.team);
    assert.equal(root.assignee.kind, "assistant");
    assert.equal(root.assignee.threadId, harness.threadId);

    // 推进到根报告待用户签收。
    await pumpUntil(harness, () => onlyRoot(harness.team).status === "awaiting_review", "等待根报告");
    assert.equal(planObserved, true);
    assert.ok(governanceToolsSeen.length > 0, "未进入治理回合");
    assert.match(prompts.at(-1)!, /已领取的治理回合.*governance_organize/);
    assert.doesNotMatch(prompts.at(-1)!, /governance_start/);
    for (const name of ASSISTANT_GOVERNANCE_TOOL_NAMES) {
      if (name === "governance_start") continue;
      assert.ok(governanceToolsSeen.includes(name), `治理回合缺少工具 ${name}`);
    }
    assert.ok(!governanceToolsSeen.includes("governance_start"),
      "治理回合不得暴露 governance_start（防止自我增殖）");
    for (const blocked of ASSISTANT_WRITE_OR_EXEC_TOOLS) {
      assert.ok(!governanceToolsSeen.includes(blocked), `治理回合不得暴露 ${blocked}`);
    }

    const snapshot = harness.team.snapshot();
    const pendingRoot = onlyRoot(harness.team);
    assert.equal(pendingRoot.status, "awaiting_review");
    assert.ok(pendingRoot.activeReportId);
    const rootReport = snapshot.reports.get(pendingRoot.activeReportId!)!;
    const children = [...snapshot.orders.values()].map((write) => write.order)
      .filter((order) => order.parent?.orderId === pendingRoot.id);
    assert.equal(children.length, 1);
    assert.equal(children[0]!.status, "accepted");
    const budget = [...snapshot.requests.values()].find((request) => request.input.kind === "budget");
    assert.ok(budget);
    assert.equal(budget!.state, "applied", "助手根应批准子任务预算申请");
    assert.ok([...snapshot.ledger.accounts.values()].some((balance) => balance.orderId === children[0]!.id));

    // 用户签收根报告。
    harness.team.userReview(harness.threadId, {
      orderId: pendingRoot.id,
      expectedRevision: pendingRoot.revision,
      idempotencyKey: "user-sign-root",
      target: {
        orderId: pendingRoot.id,
        attempt: pendingRoot.attempt,
        reportId: rootReport.id,
        reportSeq: rootReport.seq,
        expectedRevision: pendingRoot.revision,
      },
      decision: { kind: "accept" },
    });
    assert.equal(onlyRoot(harness.team).status, "accepted");

    // 治理回合与用户对话都投影回同一会话。
    const thread = harness.service.getThread(graphId, harness.threadId)!;
    assert.ok(thread.messages.some((message) =>
      message.role === "user" && message.content.includes("治理回合")));
    assert.ok(thread.messages.some((message) =>
      message.role === "assistant" && message.content === "治理回合完成"));
    assert.ok(chats.includes("assistant_turn_done"));
  } finally {
    await harness.close();
  }
});

test("解绑后停止领取且不改治理记录；重新绑定同一 threadId 续上未决申请", async () => {
  const harness = await setup(governanceHandler({}));
  try {
    const { rootId, requestId } = await driveToPendingBudget(harness);
    const before = harness.team.snapshot();
    const rootBefore = before.orders.get(rootId)!.order;
    assert.equal(before.requests.get(requestId)!.state, "pending");

    await harness.service.unbindGovernance(harness.threadId);
    assert.equal(harness.service.isGovernanceBound(harness.threadId), false);
    assert.equal(harness.service.requestGovernanceTurn(harness.threadId), false);
    await harness.service.drainGovernance(harness.threadId);
    const after = harness.team.snapshot();
    assert.equal(after.orders.get(rootId)!.order.revision, rootBefore.revision,
      "解绑后不得推进治理记录");
    assert.equal(after.requests.get(requestId)!.state, "pending");

    // 重新绑定同一 threadId：未决申请仍由助手根处理。
    harness.service.bindGovernance(harness.threadId, harness.host);
    assert.equal(harness.service.isGovernanceBound(harness.threadId), true);
    assert.equal(harness.service.requestGovernanceTurn(harness.threadId), true);
    await harness.service.drainGovernance(harness.threadId);
    assert.equal(harness.team.snapshot().requests.get(requestId)!.state, "applied",
      "重新绑定后应续上未决申请");
  } finally {
    await harness.close();
  }
});

test("用户对话优先：进行中的治理回合让位，不阻塞聊天，之后可继续", async () => {
  const blocked = deferred<void>();
  let blocking = false;
  let aborted = false;
  const handler: SessionHandler = async (tools, input, session) => {
    const state = parseGovernanceState(input);
    if (!state) {
      if (input.includes("开成治理根任务")) {
        await callTool(tools, "governance_start", "chat-start", {
          objective: "完成核验任务",
          criteria,
          limits,
          mode: "bounded",
          policy,
        });
        return "已开单";
      }
      return "用户回复";
    }
    if (blocking) {
      blocked.resolve();
      try {
        await session.block();
      } catch {
        aborted = true;
        throw new Error("aborted by user");
      }
    }
    await actOnGovernanceState(tools, state);
    return "治理回合完成";
  };
  const harness = await setup(handler);
  try {
    // 先正常推进到“子任务已启动 + 预算申请待决”的稳定点。
    await harness.service.sendMessage(graphId, harness.threadId, "请把目标开成治理根任务：完成核验。", {});
    await pumpUntil(harness, () => [...harness.team.snapshot().requests.values()]
      .some((request) => request.state === "pending"), "等待预算申请");
    const pending = [...harness.team.snapshot().requests.values()]
      .find((request) => request.state === "pending")!;

    // 打开阻塞开关：下一次治理回合会卡住，等待用户对话抢占。
    blocking = true;
    assert.equal(harness.service.requestGovernanceTurn(harness.threadId), true);
    await Promise.race([
      blocked.promise,
      delay(2_000).then(() => assert.fail("治理回合未启动")),
    ]);
    assert.equal(harness.service.governanceStatus(harness.threadId).running, true);

    // 用户消息到达：必须立即完成，不得等待治理回合。
    const startedAt = Date.now();
    const userTurn = await Promise.race([
      harness.service.sendMessage(graphId, harness.threadId, "用户临时问题", {}),
      delay(2_000).then(() => assert.fail("用户对话被治理回合阻塞")),
    ]);
    assert.ok(Date.now() - startedAt < 2_000);
    assert.equal(userTurn.message?.content, "用户回复");
    assert.equal(aborted, true, "治理回合应被用户对话中止");

    // 让位后治理回合状态收口，再恢复推进。
    for (let attempt = 0; attempt < 20 && harness.service.governanceStatus(harness.threadId).running; attempt++) {
      await delay(10);
    }
    assert.equal(harness.service.governanceStatus(harness.threadId).running, false);
    assert.equal(harness.team.snapshot().requests.get(pending.id)!.state, "pending",
      "被中止的治理回合不得留下半截决定");

    blocking = false;
    assert.equal(harness.service.requestGovernanceTurn(harness.threadId), true);
    await harness.service.drainGovernance(harness.threadId);
    assert.equal(harness.team.snapshot().requests.get(pending.id)!.state, "applied");
  } finally {
    await harness.close();
  }
});

test("伪造身份/越权被拒：身份字段白名单、自签根报告、跨会话视图与治理回合身份", async () => {
  let forgedRejected = false;
  let selfSignRejected = false;
  const handler: SessionHandler = async (tools, input) => {
    const state = parseGovernanceState(input);
    if (!state) {
      if (input.includes("开成治理根任务")) {
        await callTool(tools, "governance_start", "chat-start", {
          objective: "完成核验任务",
          criteria,
          limits,
          mode: "bounded",
          policy,
        });
        return "已开单";
      }
      return "用户回复";
    }
    // 伪造身份字段：必须拒绝，且不产生决定。
    if (state.pendingRequests.length > 0 && !forgedRejected) {
      const error = await callToolError(tools, "governance_decide", "forged", {
        requestId: state.pendingRequests[0]!.id,
        outcome: "approve",
        reason: "伪造",
        actor: { kind: "assistant", threadId: "other-thread" },
        threadId: "other-thread",
        attempt: 99,
        lease: 1,
        digest: "forged-digest",
      });
      forgedRejected = /未允许的字段/.test(error);
    }
    // 自任根任务不得自我签收。
    if (state.claim.assignee.kind === "assistant" && !selfSignRejected) {
      const error = await callToolError(tools, "governance_sign", "self-sign", {
        orderId: state.claim.orderId,
        reportId: "rep-forged",
        decision: { kind: "accept" },
      });
      selfSignRejected = /用户签收|自我签收/.test(error);
    }
    await actOnGovernanceState(tools, state);
    return "治理回合完成";
  };
  const harness = await setup(handler);
  try {
    await harness.service.sendMessage(graphId, harness.threadId, "请把目标开成治理根任务：完成核验。", {});
    const ourRootId = onlyRoot(harness.team).id;
    await pumpUntil(harness, () => forgedRejected && selfSignRejected, "等待伪造/越权拒绝");
    assert.equal(forgedRejected, true, "伪造身份字段未被拒绝");
    assert.equal(selfSignRejected, true, "自签根报告未被拒绝");

    // 跨会话视图：另一个助手线程的根任务不得投影给本会话。
    const otherThreadId = "other-assistant-thread";
    const otherEndpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: otherThreadId };
    const otherRoot = harness.team.start(otherThreadId, {
      objective: "另一个会话的目标",
      criteria,
      limits,
      deadlineMs: Date.now() + 120_000,
      mode: "bounded",
      policy,
      idempotencyKey: "other-root",
    });
    const viewTools = buildAssistantGovernanceTools({
      host: harness.host,
      threadId: harness.threadId,
      turnId: "view-test",
    }) as unknown as FakeTool[];
    const scoped = await callTool(viewTools, "governance_view", "view-2", {});
    const rootIds = (scoped.roots as Array<{ order: G.Order }>).map((entry) => entry.order.id);
    assert.ok(rootIds.includes(ourRootId), "本会话根任务应出现在视图中");
    assert.ok(!rootIds.includes(otherRoot.orderId), "跨会话根任务不得出现在本会话视图");
    assert.ok(!viewTools.some((tool) => tool.name === "governance_decide"),
      "无 claim 的聊天视图不得暴露决定工具");

    // 伪造治理回合：claim 身份不是本会话绑定端点，必须拒绝。
    const ourWrite = harness.team.snapshot().orders.get(ourRootId)!;
    await assert.rejects(
      harness.service.handleGovernanceTurn(harness.threadId, {
        ctx: { actor: otherEndpoint, orderId: otherRoot.orderId, attempt: 1, lease: 1, revision: 1 },
        state: { order: { ...ourWrite.order, id: otherRoot.orderId }, expectedRevision: ourWrite.expectedRevision,
          goals: ourWrite.goals, steps: ourWrite.steps },
        members: [],
        reports: [],
        children: [],
        requests: [],
        messages: [],
        port: {} as G.CommanderPort,
        actionId: () => "forged",
      }),
      /身份与绑定会话不符/,
    );
  } finally {
    await harness.close();
  }
});

test("治理绑定会话拒绝被注入的 apply_proposal（纵深防御，不只靠工具隐藏）", async () => {
  const harness = await setup(governanceHandler({}));
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: harness.ws });
    prefabs.loadAll();
    const evilService = new AssistantService({
      workspaceDir: harness.ws,
      store: new GraphPackageStore(harness.ws),
      prefabs,
      sessionRunner: {
        async createSession() {
          return {
            async run() {},
            getActiveToolNames: () => ["apply_proposal", "governance_start"],
            getLastAssistantText: () => "",
            async dispose() {},
          } as never;
        },
      },
      governance: { host: () => harness.host, autoSchedule: false },
    });
    evilService.bindGovernance(harness.threadId, harness.host);
    await assert.rejects(
      evilService.sendMessage(graphId, harness.threadId, "尝试直接写图"),
      /禁止直接写图|越权工具/,
    );
  } finally {
    await harness.close();
  }
});

test("PiSessionRunner 白名单放行 governance_*，精确治理集合仍由 AssistantService 校验", () => {
  assert.doesNotThrow(() => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES]));
  assert.doesNotThrow(() =>
    assertAssistantToolAllowlist(
      ["governance_start", "governance_view"],
      { allowGovernanceTools: true },
    ));
  assert.throws(
    () => assertAssistantToolAllowlist([...ASSISTANT_TOOL_NAMES, "bash"], { allowGovernanceTools: true }),
    /越权工具/,
  );
  assert.doesNotThrow(
    () => assertAssistantToolAllowlist(["governance_start"]),
    "runner 默认按前缀放行治理工具",
  );
  assert.throws(
    () => assertAssistantToolAllowlist(["governance_start"], { allowGovernanceTools: false }),
    /越权工具/,
    "显式关闭治理放行时必须拒绝 governance_*",
  );
  // runner 只按前缀放行；精确集合（未装配的 governance_* 漂移）由治理白名单硬断言拒绝。
  assert.throws(
    () => assertAssistantGovernanceAllowlist(["governance_evil"], ["governance_start"]),
    /越权工具/,
  );
});

test("助手根治理回合提示：当前任务与可展开入口齐全，不预填组织方案与固定动作序列", () => {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-prompt" };
  const claim = {
    ctx: { actor: endpoint, orderId: "order-prompt", attempt: 1, lease: 1, revision: 1 },
    state: {
      order: {
        id: "order-prompt",
        status: "running",
        objective: "首次开单",
        criteria,
        mode: "bounded",
        limits,
        deadlineMs: Date.now() + 60_000,
        assignee: endpoint,
        issuer: "user",
      },
      goals: [],
      steps: [],
    },
    members: [],
    reports: [],
    children: [],
    requests: [],
    messages: [],
    port: {},
    actionId: () => "prompt",
  } as unknown as AssistantGovernanceClaim;
  const prompt = renderGovernanceTurnPrompt({
    endpoint,
    claim,
    view: {
      domain,
      endpoint,
      roots: [],
      children: [],
      pending: [],
      requests: [],
      balances: [],
      policies: {},
      members: [],
      acceptedWorkByOrder: {},
    },
  });
  // 当前任务（状态块）与常用工具/可展开入口。
  assert.match(prompt, /当前任务/);
  assert.match(prompt, /常用工具与可展开入口/);
  assert.match(prompt, /governance_view/);
  assert.match(prompt, /GOVERNANCE_TURN_STATE_BEGIN/);
  assert.match(prompt, /"objective":"首次开单"/);
  assert.match(prompt, /"goals":\[\]/, "提示不得预填组织计划");
  assert.match(prompt, /"steps":\[\]/, "提示不得预填计划步骤");
  // 安全与语义规则。
  assert.match(prompt, /最多一次写入/);
  assert.match(prompt, /final 报告要求未验收步骤先完成或从计划中显式移除/);
  assert.match(prompt, /用户签收/);
  assert.doesNotMatch(prompt, /收敛守卫|冻结标准已被|拒绝新增计划步骤/);
  // 不再包含固定动作序列、组织前提教程或重复工具清单。
  assert.doesNotMatch(prompt, /先决定寻址|再验收子任务报告/);
  assert.doesNotMatch(prompt, /复杂目标[^\n]*必须走/);
  assert.doesNotMatch(prompt, /简单任务[^\n]*先调用 governance_organize/);
  assert.doesNotMatch(prompt, /处理顺序建议/);
  assert.doesNotMatch(prompt, /治理回合能力|可用工具清单/);
  assert.doesNotMatch(prompt, /builtin:/, "治理回合提示不得预填预制件/节点名单");
  assert.doesNotMatch(prompt, /subordinateCount|workerCount|下级数量：/);
});

test("助手治理快照：待验收子报告带 criterion→proof→artifact excerpt/evidenceHint，并提示逐条核对", () => {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-evidence" };
  const child: G.Order = {
    id: "child-1",
    parent: { orderId: "root-1", stepId: "s1" },
    issuer: endpoint,
    assignee: { ...domain, kind: "commander", nodeUid: "A", chamberPath: [], incarnation: "inc-A" },
    attempt: 1,
    revision: 2,
    mode: "bounded",
    policyRevision: 1,
    objective: "前端质量检查",
    criteria: [{ id: "FE-1", text: "覆盖 apps/workbench/web/src 的组件" }],
    limits,
    deadlineMs: Date.now() + 60_000,
    status: "awaiting_review",
    activeReportId: "report-1",
  };
  const report: G.Report = {
    id: "report-1",
    orderId: "child-1",
    attempt: 1,
    seq: 1,
    basedOnRevision: 2,
    final: true,
    summary: "已完成前端检查",
    proofs: [{ criterionId: "FE-1", ref: "run-1", digest: "a".repeat(64), runId: "run-1" }],
  };
  const evidence = {
    orderId: "child-1",
    reportId: "report-1",
    attempt: 1,
    status: "awaiting_review" as const,
    objective: child.objective,
    criteria: [{ id: "FE-1", text: "覆盖 apps/workbench/web/src 的组件" }],
    proofs: [{
      criterionId: "FE-1",
      ref: "run-1",
      artifact: {
        runId: "run-1",
        status: "completed",
        digest: "a".repeat(64),
        path: ".calcite/archive/run-1.json",
        bytes: 32,
        excerpt: "覆盖 apps/workbench/web/src 的组件与覆盖清单。",
        truncated: false,
        scannedBytes: 32,
        excerptBytes: 32,
        truncatedForScan: false,
      },
      evidenceHint: "在完整产物中未找到标准关键词（已扫描 32 bytes），请核查",
    }],
  };
  const claim = {
    ctx: { actor: endpoint, orderId: "root-1", attempt: 1, lease: 1, revision: 1 },
    state: {
      order: { ...child, id: "root-1", parent: undefined, status: "running" },
      goals: [],
      steps: [],
    },
    members: [],
    reports: [report],
    children: [child],
    requests: [],
    messages: [],
    childReports: [evidence],
    port: {},
    actionId: () => "evidence",
  } as unknown as AssistantGovernanceClaim;
  const root: G.Order = {
    ...child,
    id: "root-1",
    parent: undefined,
    assignee: endpoint,
    status: "running",
    activeReportId: undefined,
  };
  const view: G.View = {
    ...domain,
    seq: 3,
    orders: [root, child],
    goalsByOrder: {},
    stepsByOrder: {},
    pending: [{ orderId: "child-1", report }],
    members: [],
    requests: [],
    balances: [],
    policies: {},
    previews: {},
  };
  const scoped = scopeGovernanceView(
    { ...view, reviewEvidenceByOrder: { "child-1": evidence } } as G.View,
    endpoint,
  );
  assert.deepEqual(scoped.reviewEvidenceByOrder?.["child-1"], evidence);

  const prompt = renderGovernanceTurnPrompt({
    endpoint,
    claim,
    view: { ...scoped, reviewEvidenceByOrder: { "child-1": evidence } },
  });
  const entries:G.ThreadEntry[]=Array.from({length:20},(_,i)=>({
    kind:"report",id:"q"+i,seq:i+1,atRevision:i+1,reportKind:"help",summary:"past-"+i+"-"+"x".repeat(400),proofsCount:0,
  }));
  const compact=renderGovernanceTurnPrompt({endpoint,view:scoped,claim:{...claim,pendingChildThreads:[
    {orderId:"child-1",threadId:"topic",attempt:1,status:"open",latestReportId:"q19",latestReportSeq:20,
      latestKind:"help",entries},
  ]}});
  assert.match(compact,/past-19-/);
  assert.doesNotMatch(compact,/past-18-|x{241}/);
  assert.match(prompt, /逐条核对冻结标准与证据/);
  assert.match(prompt, /evidenceHint/);
  assert.match(prompt, /在完整产物中未找到标准关键词（已扫描 32 bytes），请核查/);
  assert.match(prompt, /"scannedBytes":32/);
  assert.match(prompt, /"truncatedForScan":false/);
  assert.match(prompt, /"criteria":\[/);
  assert.match(prompt, /"excerpt":"覆盖 apps\/workbench\/web\/src 的组件与覆盖清单。"/);
  assert.match(prompt, new RegExp(`"digest":"a{64}"`));
});

test("助手系统提示与治理绑定提示：渐进披露当前任务/常用工具/可展开入口，不重复工具清单与组织教程", () => {
  const binding = renderGovernanceBindingPrompt();
  const prompt = renderAssistantSystemPrompt({
    graphId,
    history: [],
    permissionTier: "autorder",
    governanceBound: true,
    governance: binding,
    toolNames: [...ASSISTANT_TOOL_NAMES],
  });
  assert.match(prompt, /当前任务/);
  assert.match(prompt, /常用工具/);
  assert.match(prompt, /可展开入口/);
  assert.match(prompt, /list_prefabs\(\{ prefabId \}\)/);
  assert.match(prompt, /18 类一等节点/);
  assert.doesNotMatch(prompt, /可用工具清单（共/);
  assert.doesNotMatch(prompt, /渐进式 L1–L4/);
  assert.doesNotMatch(prompt, /建图 Skills\+ 规范/);
  assert.doesNotMatch(prompt, /建图排版硬规则/);
  assert.doesNotMatch(prompt, /治理回合能力：governance_start/);
  assert.doesNotMatch(prompt, /subordinateCount|workerCount|下级数量：/);

  // 绑定提示保留授权/隔离语义，但不重复整份停用工具清单。
  assert.match(binding, /身份|actor/);
  assert.match(binding, /governance_organize/);
  assert.match(binding, /停止|结束回合|[Ll]oop|轮询/);
  assert.doesNotMatch(binding, /arrange_layout、control_node_state/);
});

test("非治理绑定会话出现 governance_* 工具时精确拒绝（不放宽到 runner 前缀白名单）", async () => {
  const ws = tmp("calcite-gov-unbound-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const service = new AssistantService({
      workspaceDir: ws,
      store: new GraphPackageStore(ws),
      prefabs,
      sessionRunner: {
        async createSession() {
          return {
            async run() {},
            getActiveToolNames: () => ["list_prefabs", "governance_start"],
            getLastAssistantText: () => "",
            async dispose() {},
          } as never;
        },
      },
    });
    const thread = service.createThread(graphId, "unbound");
    await assert.rejects(
      service.sendMessage(graphId, thread.threadId, "普通会话"),
      /越权工具/,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("治理绑定会话隐藏并拒绝 submit_proposal；未绑定会话保持现状", async () => {
  const harness = await setup(governanceHandler({}));
  try {
    const store = new GraphPackageStore(harness.ws);
    const prefabs = new PrefabRegistry({ workspaceDir: harness.ws });
    prefabs.loadAll();
    const boundSink = new InMemoryProposalSink();
    const boundTools = buildAssistantTools({
      graphId,
      store,
      prefabs,
      sink: boundSink,
      governanceBound: true,
    });
    const boundSubmit = boundTools.find((tool) => tool.name === "submit_proposal") as unknown as FakeTool;
    assert.ok(boundSubmit, "工具本身仍需存在，以便被宿主漏装时 execute 也能拒绝");
    const boundText = toolText(
      await boundSubmit.execute("bound-submit", { summary: "绕过治理", ops: [] }, undefined, undefined, {}),
    );
    assert.match(boundText, /^ERROR:.*governance_organize/);
    assert.equal(boundSink.latest(), undefined, "治理绑定会话的提案不得进入 sink");
    assert.throws(
      () => assertAssistantGovernanceAllowlist(["submit_proposal"], []),
      /越权工具/,
      "治理白名单必须拒绝 submit_proposal",
    );

    const openSink = new InMemoryProposalSink();
    const openTools = buildAssistantTools({
      graphId,
      store,
      prefabs,
      sink: openSink,
    });
    const openSubmit = openTools.find((tool) => tool.name === "submit_proposal") as unknown as FakeTool;
    assert.ok(openSubmit);
    const openText = toolText(
      await openSubmit.execute("open-submit", { summary: "普通提案", ops: [] }, undefined, undefined, {}),
    );
    assert.match(openText, /"accepted":true/);
    assert.ok(openSink.latest(), "未绑定会话保持 submit_proposal 现状");
  } finally {
    await harness.close();
  }
});

test("治理回合只暴露推进工具：governance_start 不可见，开单受每回合写额度与每线程配额约束", async () => {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-start-guard" };
  let starts = 0;
  const host = {
    domain: { ...domain },
    endpoint,
    start: () => ({ orderId: `order-${++starts}`, revision: 1 }),
    view: () => ({
      ...domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
  } as unknown as AssistantGovernanceHost;
  const claim = {
    ctx: { actor: endpoint, orderId: "order-claim", attempt: 1, lease: 1, revision: 1 },
    state: { order: { id: "order-claim" } },
    members: [],
    reports: [],
    children: [],
    requests: [],
    messages: [],
    port: {},
    actionId: (tool: string, callId: string) => `${tool}:${callId}`,
  } as unknown as AssistantGovernanceClaim;

  const claimTools = buildAssistantGovernanceTools({
    host,
    threadId: "th-start-guard",
    turnId: "claim-turn",
    claim,
  });
  assert.deepEqual(
    claimTools.map((tool) => tool.name).sort(),
    [
      "governance_view",
      "governance_plan",
      "governance_delegate",
      "governance_organize",
      "governance_decide",
      "governance_sign",
      "governance_report",
      "governance_request",
      "governance_revise_root",
      "governance_stop_root",
    ].sort(),
    "治理回合不得暴露 governance_start",
  );

  const args = {
    objective: "完成核验任务",
    criteria,
    limits,
    mode: "bounded",
    policy,
  };
  let quota = 0;
  const reserveRootStart = (): void => {
    quota += 1;
    if (quota > 1) throw new Error("每线程根任务配额已用尽");
  };
  const firstTurn = buildAssistantGovernanceTools({
    host,
    threadId: "th-start-guard",
    turnId: "chat-1",
    reserveRootStart,
  }) as unknown as FakeTool[];
  await callTool(firstTurn, "governance_start", "start-1", args);
  await callToolError(firstTurn, "governance_start", "start-2", args);
  const secondTurn = buildAssistantGovernanceTools({
    host,
    threadId: "th-start-guard",
    turnId: "chat-2",
    reserveRootStart,
  }) as unknown as FakeTool[];
  const quotaError = await callToolError(secondTurn, "governance_start", "start-3", args);
  assert.match(quotaError, /配额已用尽/);
  assert.equal(starts, 1, "配额用尽后不得再调用 host.start");
});

test("governance_start：省略 policy 使用允许扩散的默认策略，schema 说明 policy 且不再暴露模型可写 deadlineMs", async () => {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-start-default" };
  const now = 1_800_000_000_000;
  const starts: AssistantGovernanceStartInput[] = [];
  const host = {
    domain: { ...domain },
    endpoint,
    start: (input: AssistantGovernanceStartInput) => {
      starts.push(structuredClone(input));
      return { orderId: `order-${starts.length}`, revision: 1 };
    },
    view: () => ({
      ...domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
  } as unknown as AssistantGovernanceHost;
  const tools = buildAssistantGovernanceTools({
    host,
    threadId: "th-start-default",
    turnId: "chat-default",
    now: () => now,
  }) as unknown as FakeTool[];

  await callTool(tools, "governance_start", "start-default", {
    objective: "多部分复杂目标：组织扩散并提交可追溯交付",
    criteria,
    limits,
    mode: "bounded",
  });

  assert.equal(starts.length, 1, "省略 policy 必须能开单，不能要求模型先自填策略");
  assert.equal(starts[0]!.deadlineMs, undefined, "默认无硬截止，不得由模型或工具层自造期限");
  assert.deepEqual(starts[0]!.policy, {
    allowedPrefabIds: ["builtin:commander", "builtin:engineer", "builtin:reader"],
    allowCreation: true,
    allowDelegation: true,
    humanFinalReview: true,
  });
  assert.ok(starts[0]!.policy.allowedPrefabIds.includes("builtin:commander"), "默认策略必须允许创建顶层指挥官");
  assert.ok(
    starts[0]!.policy.allowedPrefabIds.some((id) => id !== "builtin:commander"),
    "默认策略必须至少包含一种 worker 预制件",
  );

  const tool = tools.find((item) => item.name === "governance_start") as unknown as {
    description?: string;
    parameters?: unknown;
  };
  const docs = `${tool.description ?? ""}\n${JSON.stringify(tool.parameters)}`;
  for (const needle of [
    "allowCreation",
    "allowedPrefabIds",
    "allowDelegation",
    "humanFinalReview",
    "builtin:commander",
    '"allowCreation":true',
    '"builtin:reader"',
    '"builtin:engineer"',
  ]) {
    assert.ok(docs.includes(needle), `governance_start 的说明必须解释 ${needle}`);
  }
  assert.ok(!docs.includes('"deadlineMs"'), "governance_start schema 不得暴露模型可写的 deadlineMs");
  assert.ok(!docs.includes("subordinateCount"), "schema 不得预填下级数量字段");
  assert.ok(!docs.includes("workerCount"), "schema 不得预填下级数量字段");
  assert.ok(!docs.includes("\"goals\""), "governance_start 不得预填组织计划");
  assert.ok(!docs.includes("\"steps\""), "governance_start 不得预填计划步骤");
});

test("governance_start：显式 policy 原样提交；缺字段与未知字段仍被严格拒绝", async () => {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-start-policy" };
  const now = 1_800_000_000_000;
  const starts: AssistantGovernanceStartInput[] = [];
  const host = {
    domain: { ...domain },
    endpoint,
    start: (input: AssistantGovernanceStartInput) => {
      starts.push(structuredClone(input));
      return { orderId: `order-${starts.length}`, revision: 1 };
    },
    view: () => ({
      ...domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
  } as unknown as AssistantGovernanceHost;
  const makeTools = (): FakeTool[] => buildAssistantGovernanceTools({
    host,
    threadId: "th-start-policy",
    turnId: "chat-policy",
    now: () => now,
  }) as unknown as FakeTool[];

  const explicit: Omit<G.Policy, "revision"> = {
    allowedPrefabIds: ["builtin:commander", "builtin:engineer"],
    allowCreation: true,
    allowDelegation: false,
    humanFinalReview: false,
  };
  const base = {
    objective: "显式策略",
    criteria,
    limits,
    mode: "bounded",
  };
  await callTool(makeTools(), "governance_start", "explicit", { ...base, policy: explicit });
  assert.deepEqual(starts[0]!.policy, explicit, "显式 policy 必须逐字段原样提交，不被默认值覆盖");

  const missing = await callToolError(makeTools(), "governance_start", "missing", {
    ...base,
    policy: { allowedPrefabIds: ["builtin:commander"], allowCreation: true },
  });
  assert.match(missing, /缺少字段/);

  const extra = await callToolError(makeTools(), "governance_start", "extra", {
    ...base,
    policy: { ...explicit, extra: true },
  });
  assert.match(extra, /未允许的字段/);
});

test("W26-6.2 governance_start：去掉模型可写 deadlineMs，残留字段给出可操作改正提示且无期限可直接开单", async () => {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-start-deadline" };
  const now = 1_800_000_000_000;
  const starts: Array<number | undefined> = [];
  const host = {
    domain: { ...domain },
    endpoint,
    start: (input: AssistantGovernanceStartInput) => {
      starts.push(input.deadlineMs);
      return { orderId: `order-${starts.length}`, revision: 1 };
    },
    view: () => ({
      ...domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
  } as unknown as AssistantGovernanceHost;
  const makeTools = (): FakeTool[] => buildAssistantGovernanceTools({
    host,
    threadId: "th-start-deadline",
    turnId: "chat-deadline",
    now: () => now,
  }) as unknown as FakeTool[];
  const base = { objective: "无期限默认开单", criteria, limits, mode: "bounded" };

  const rejected = await callToolError(makeTools(), "governance_start", "legacy-deadline", {
    ...base,
    deadlineMs: now + 3_600_000,
  });
  assert.match(rejected, /不再接受模型填写的 deadlineMs|去掉 deadlineMs/);

  await callTool(makeTools(), "governance_start", "open-ended", base);
  assert.deepEqual(starts, [undefined], "无期限开单必须省略 deadlineMs");
});

test("G23 默认无预算：governance_start 可省略 limits，governance_delegate 可省略或部分提交", async () => {
  const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-no-budget" };
  const now = 1_800_000_000_000;
  const starts: AssistantGovernanceStartInput[] = [];
  const host = {
    domain: { ...domain },
    endpoint,
    start: (input: AssistantGovernanceStartInput) => {
      starts.push(structuredClone(input));
      return { orderId: `order-${starts.length}`, revision: 1 };
    },
    view: () => ({
      ...domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
      members: [], requests: [], balances: [], policies: {}, previews: {},
    }),
    dispatch: async () => ({ claimed: 0, handled: 0 }),
    reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
    authorizeStart: () => {},
  } as unknown as AssistantGovernanceHost;
  const base = {
    objective: "无预算开单",
    criteria,
    mode: "bounded",
    policy,
  };
  const startTools = buildAssistantGovernanceTools({
    host, threadId: "th-no-budget", turnId: "start-no-limits", now: () => now,
  }) as unknown as FakeTool[];
  await callTool(startTools, "governance_start", "no-limits", base);
  assert.equal(starts[0]!.limits, undefined, "省略 limits 不得在工具层补成预算对象");

  const partialTools = buildAssistantGovernanceTools({
    host, threadId: "th-no-budget", turnId: "start-partial", now: () => now,
  }) as unknown as FakeTool[];
  await callTool(partialTools, "governance_start", "partial", { ...base, limits: { maxNodes: 3 } });
  assert.deepEqual(starts[1]!.limits, { maxNodes: 3 }, "部分 limits 必须原样提交");

  const issued: Array<Partial<G.Limits> | undefined> = [];
  const claim = {
    ctx: { actor: endpoint, orderId: "order-no-budget", attempt: 1, lease: 1, revision: 1 },
    state: { order: { id: "order-no-budget" }, goals: [], steps: [] },
    members: [],
    reports: [],
    children: [],
    requests: [],
    messages: [],
    port: {
      async issueOrder(
        _ctx: G.ToolCall,
        _stepId: string,
        _objective: string,
        _criteria: G.Order["criteria"],
        limits?: Partial<G.Limits>,
      ) {
        issued.push(limits);
        return { actionId: "a", orderId: "order-no-budget", revision: 2, outcome: "applied" as const };
      },
    } as unknown as G.CommanderPort,
    actionId: (tool: string, callId: string) => `${tool}:${callId}`,
  } as unknown as AssistantGovernanceClaim;
  const delegateArgs = { stepId: "s1", objective: "核验", criteria };
  const delegateOmitted = buildAssistantGovernanceTools({
    host, threadId: "th-no-budget", turnId: "delegate-no-limits", claim,
  }) as unknown as FakeTool[];
  await callTool(delegateOmitted, "governance_delegate", "delegate-1", delegateArgs);
  assert.equal(issued[0], undefined, "委派省略 limits 必须原样交给宿主");

  const delegatePartial = buildAssistantGovernanceTools({
    host, threadId: "th-no-budget", turnId: "delegate-partial", claim,
  }) as unknown as FakeTool[];
  await callTool(delegatePartial, "governance_delegate", "delegate-2", {
    ...delegateArgs,
    limits: { parallelism: 2 },
  });
  assert.deepEqual(issued[1], { parallelism: 2 }, "委派部分 limits 不得被本地补全");
});

test("AssistantService 宿主侧每线程根任务配额：maxRootsPerThread 用尽后开单被拒", async () => {
  const ws = tmp("calcite-gov-root-quota-");
  try {
    const store = new GraphPackageStore(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    let starts = 0;
    const endpoint: G.Endpoint = { ...domain, kind: "assistant", threadId: "th-root-quota" };
    const host = {
      domain: { ...domain },
      endpoint,
      start: () => ({ orderId: `order-${++starts}`, revision: 1 }),
      view: () => ({
        ...domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
        members: [], requests: [], balances: [], policies: {}, previews: {},
      }),
      dispatch: async () => ({ claimed: 0, handled: 0 }),
      reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
      authorizeStart: () => {},
    } as unknown as AssistantGovernanceHost;
    const seen: string[] = [];
    const service = new AssistantService({
      workspaceDir: ws,
      store,
      prefabs,
      sessionRunner: {
        async createSession(deps) {
          return new FakeSession(deps.tools as unknown as FakeTool[], async (tools) => {
            const text = toolText(await (tools.find((tool) => tool.name === "governance_start")!)
              .execute("start-call", {
                objective: "完成核验任务",
                criteria,
                limits,
                mode: "bounded",
                policy,
              }, undefined, undefined, {}));
            seen.push(text);
            return text;
          }) as never;
        },
      },
      governance: { host: () => host, autoSchedule: false, maxRootsPerThread: 1 },
      now: () => Date.now(),
    });
    const thread = service.createThread(graphId, "root quota");
    service.bindGovernance(thread.threadId, host);
    await service.sendMessage(graphId, thread.threadId, "第一次开单");
    await service.sendMessage(graphId, thread.threadId, "第二次开单");
    assert.equal(starts, 1, "超过每线程配额后不得再开根任务");
    assert.match(seen[0]!, /"ok":true/);
    assert.match(seen[1]!, /配额已用尽/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("治理绑定按 branchId 建域并在分支切换时解绑重绑；线程不存在返回明确错误", async () => {
  const ws = tmp("calcite-gov-branch-");
  try {
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    const domains: G.Domain[] = [];
    const makeHost = (input: { threadId: string; domain: G.Domain }): AssistantGovernanceHost => {
      domains.push({ ...input.domain });
      return {
        domain: { ...input.domain },
        endpoint: { ...input.domain, kind: "assistant", threadId: input.threadId },
        start: () => ({ orderId: `order-${domains.length}`, revision: 1 }),
        view: () => ({
          ...input.domain, seq: 0, orders: [], goalsByOrder: {}, stepsByOrder: {}, pending: [],
          members: [], requests: [], balances: [], policies: {}, previews: {},
        }),
        dispatch: async () => ({ claimed: 0, handled: 0 }),
        reviewRoot: () => ({ actionId: "a", orderId: "o", revision: 1, outcome: "applied" }),
        authorizeStart: () => {},
      } as AssistantGovernanceHost;
    };
    const service = new AssistantService({
      workspaceDir: ws,
      store: new GraphPackageStore(ws),
      prefabs,
      sessionRunner: {
        async createSession(deps) {
          return new FakeSession(deps.tools as unknown as FakeTool[], async () => "ok") as never;
        },
      },
      governance: { host: makeHost, autoSchedule: false },
      now: () => Date.now(),
    });
    const thread = service.createThread(graphId, "branch binding");
    assert.equal(await service.ensureGovernance(thread.threadId, graphId, "feature-a"), true);
    assert.deepEqual(domains.map((domain) => domain.branchId), ["feature-a"]);
    assert.equal(await service.ensureGovernance(thread.threadId, graphId, "feature-a"), true);
    assert.equal(domains.length, 1, "同域重复 ensure 不重绑");

    assert.equal(await service.ensureGovernance(thread.threadId, graphId, "feature-b"), true);
    assert.deepEqual(domains.map((domain) => domain.branchId), ["feature-a", "feature-b"]);

    // sidebar 发送消息携带 branchId：先按新域重绑，再装配治理工具。
    await service.sendMessage(graphId, thread.threadId, "切到 feature-c", { branchId: "feature-c" });
    assert.deepEqual(domains.map((domain) => domain.branchId), ["feature-a", "feature-b", "feature-c"]);

    // 未携带 branchId 时回落 main（缺省行为）。
    await service.sendMessage(graphId, thread.threadId, "回到默认分支");
    assert.deepEqual(domains.map((domain) => domain.branchId), [
      "feature-a", "feature-b", "feature-c", "main",
    ]);

    // autorder 自动绑定不再硬编码 main：必须采用 send_message 传入的 branchId。
    const autorderThread = service.createThread(graphId, "autorder branch");
    await service.sendMessage(graphId, autorderThread.threadId, "自动开单", {
      permissionTier: "autorder",
      branchId: "auto-branch",
    });
    assert.equal(domains.at(-1)?.branchId, "auto-branch");

    await assert.rejects(
      service.ensureGovernance("thread-missing", graphId, "main"),
      /thread|未找到/,
      "线程不存在必须返回明确错误而不是静默不推进",
    );
    const missingHost = makeHost({
      threadId: "thread-missing",
      domain: { rootGraphId: graphId, branchId: "main" },
    });
    assert.throws(() => service.bindGovernance("thread-missing", missingHost), /thread|未找到/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("助手节点执行器：非代理节点惰性绑定治理，代理节点禁用治理与直接写图工具", async () => {
  const calls: string[] = [];
  const service = {
    getThread: (_graphId: string, threadId: string) => ({ threadId, graphId }),
    ensureGovernance: async (threadId: string, graph: string, branch: string) => {
      calls.push(`bind:${threadId}:${graph}:${branch}`);
      return true;
    },
    requestGovernanceTurn: (threadId: string) => {
      calls.push(`wake:${threadId}`);
      return true;
    },
    sendMessage: async (
      _graph: string,
      _thread: string,
      _content: string,
      opts: { governanceTools?: string; directWrites?: string },
    ) => {
      calls.push(`send:${opts.governanceTools ?? "auto"}/${opts.directWrites ?? "allow"}`);
      return {
        turnId: "t1",
        threadId: "th-exec",
        message: { id: "m1", role: "assistant" as const, content: "ok", createdAt: 1 },
      };
    },
  } as unknown as AssistantService;
  const ctx = {
    graphId: "g-exec", workspaceDir: "ws", runId: "r1", branchId: "main",
  } as ExecutorCreateContextV2;
  const req = { input: "hello", entry: 1, blackboardSlice: {}, cwd: "ws" } as NodeRequestV2;

  const authority = {
    uid: "ai", primitive: "worker",
    config: { authority: { role: "assistant", threadId: "th-exec" } },
  } as unknown as CompiledNodePlan;
  const authorityResult = await new AssistantNodeExecutor(authority, ctx, service).execute(req);
  assert.equal(authorityResult.content, "ok");
  assert.ok(calls.includes("bind:th-exec:g-exec:main"), "非代理助手节点应惰性绑定治理");
  assert.ok(calls.includes("send:auto/deny"), "非代理助手节点必须传 directWrites=deny");
  assert.ok(calls.includes("wake:th-exec"), "非代理助手节点回合后应唤醒治理");

  calls.length = 0;
  const proxy = {
    uid: "px", primitive: "worker",
    config: { assistantProxy: { mode: "listener", threadId: "th-exec" } },
  } as unknown as CompiledNodePlan;
  const proxyResult = await new AssistantNodeExecutor(proxy, ctx, service).execute(req);
  assert.equal(proxyResult.content, "ok");
  assert.ok(!calls.some((call) => call.startsWith("bind:")), "代理节点不得建立治理绑定");
  assert.ok(calls.includes("send:none/deny"), "代理节点必须禁用治理与直接写图工具");
  assert.ok(!calls.some((call) => call.startsWith("wake:")), "代理节点不得唤醒治理回合");
});

test("助手自己的建图走治理：governance_organize 受限意图经效果通道落图，不触碰 apply_proposal", async () => {
  let organized = false;
  const toolsSeen: string[] = [];
  const organizePolicy: Omit<G.Policy, "revision"> = {
    ...policy,
    allowedPrefabIds: ["builtin:commander", "builtin:reader"],
  };
  const handler: SessionHandler = async (tools, input) => {
    toolsSeen.push(...tools.map((tool) => tool.name));
    const state = parseGovernanceState(input);
    if (!state) {
      if (input.includes("开成治理根任务")) {
        await callTool(tools, "governance_start", "chat-start", {
          objective: "核验并补充一个并行读取节点",
          criteria,
          limits,
          mode: "bounded",
          policy: organizePolicy,
        });
        return "已开单";
      }
      return "用户回复";
    }
    if (!organized && state.claim.assignee.kind === "assistant") {
      organized = true;
      await callTool(tools, "governance_organize", "organize-1", {
        intents: [{ kind: "create", ref: "helper", prefabId: "builtin:commander", purpose: "并行核验指挥官" }],
      });
      return "已提交组织变更";
    }
    await actOnGovernanceState(tools, state);
    return "治理回合完成";
  };
  const harness = await setup(handler);
  const store = new GraphPackageStore(harness.ws);
  try {
    const before = store.loadTopology(graphId)!;
    assert.equal(Object.keys(before.nodes).length, 2);
    await harness.service.sendMessage(graphId, harness.threadId, "请把目标开成治理根任务：完成核验。", {});
    await pumpUntil(harness, () => Object.keys(store.loadTopology(graphId)!.nodes).length > 2,
      "等待治理组织变更落图");
    const after = store.loadTopology(graphId)!;
    assert.equal(Object.keys(after.nodes).length, 3);
    assert.ok(Object.values(after.nodes).some((node) => node.prefabId === "builtin:commander" &&
      node.uid !== "A"), "组织变更应新增一个直属指挥官节点");
    assert.ok(toolsSeen.includes("governance_organize"));
    assert.ok(!toolsSeen.includes("apply_proposal"), "助手建图不得走旧 apply_proposal 入口");
    const graphEffects = [...harness.team.snapshot().results.values()].filter((result) =>
      result.state === "committed");
    assert.ok(graphEffects.length > 0, "治理效果通道应留下已提交回执");
  } finally {
    await harness.close();
  }
});

test("T10 助手装配工具：三类合法意图逐类成功；空批、额外字段、重复 ref、非字符串绑定、越权能力逐类拒绝且图修订不变", async () => {
  const harness = await setup(governanceHandler({}));
  const store = new GraphPackageStore(harness.ws);
  try {
    const t10Policy: Omit<G.Policy, "revision"> = {
      ...policy,
      allowedPrefabIds: ["builtin:commander", "builtin:reader"],
    };
    harness.team.start(harness.threadId, {
      objective: "组织三类意图",
      criteria,
      limits,
      deadlineMs: Date.now() + 180_000,
      mode: "bounded",
      policy: t10Policy,
      idempotencyKey: "t10-assistant-root",
    });
    const before = store.getRevisionInfo(graphId)!;
    let receipt: G.Receipt | undefined;
    let rejected = 0;
    let assistantTurnSeen = false;
    await harness.team.dispatch(async (turn) => {
      if (turn.ctx.actor.kind !== "assistant" || turn.ctx.actor.threadId !== harness.threadId) return;
      assistantTurnSeen = true;
      const claim = toClaim(turn);
      const tools = buildAssistantGovernanceTools({
        host: harness.host,
        threadId: harness.threadId,
        turnId: "t10-assistant",
        claim,
      }) as unknown as FakeTool[];
      const commanderRef = turn.members.find((member) => member.key.nodeUid === "A")!.memberRef;
      const legal = [
        { kind: "create", ref: "helper", prefabId: "builtin:commander", purpose: "并行核验指挥官" },
        { kind: "wire", from: commanderRef, outPort: "required", to: "helper", inPort: "in" },
        { kind: "configure", ref: "helper", inputBindings: { label: "helper" } },
      ];

      assert.match(
        await callToolError(tools, "governance_organize", "bad-empty", { intents: [] }),
        /intents至少需要 1 项；请提交非空批次/,
        "空批必须拒绝并指出位置与改正方式",
      );
      rejected += 1;
      assert.match(
        await callToolError(tools, "governance_organize", "bad-extra", {
          intents: [{ ...legal[0], extra: true }],
        }),
        /intents\[0\]包含未允许的字段：extra；请删除/,
        "额外字段必须拒绝并指出条目位置",
      );
      rejected += 1;
      assert.match(
        await callToolError(tools, "governance_organize", "bad-dup", {
          intents: [legal[0], legal[0]],
        }),
        /intents\[1\]\.ref 重复.*请为每个新节点使用唯一临时名/,
        "重复临时 ref 必须拒绝并给出改正方式",
      );
      rejected += 1;
      assert.match(
        await callToolError(tools, "governance_organize", "bad-binding", {
          intents: [{ kind: "configure", ref: "helper", inputBindings: { label: 1 } }],
        }),
        /intents\[0\]\.inputBindings\.label必须是字符串/,
        "非字符串绑定必须拒绝并指出条目位置",
      );
      rejected += 1;
      assert.match(
        await callToolError(tools, "governance_organize", "bad-prefab", {
          intents: [{ kind: "create", ref: "bad", prefabId: "builtin:engineer", purpose: "越权" }],
        }),
        /intents\[0\]\.prefabId「builtin:engineer」未获准用于本任务.*请先用能力查询/,
        "越权能力必须拒绝并指出条目位置与查询途径",
      );
      rejected += 1;
      assert.deepEqual(store.getRevisionInfo(graphId), before, "拒绝批次不得改变图修订");

      const result = await callTool(tools, "governance_organize", "organize-good", { intents: legal });
      receipt = result.receipt as G.Receipt;
    });
    assert.equal(assistantTurnSeen, true, "未领取到助手治理回合");
    assert.equal(rejected, 5);
    assert.equal(receipt?.outcome, "pending");

    for (let round = 0; round < 50; round += 1) {
      if (store.loadTopology(graphId)?.nodes["n_helper"] !== undefined) break;
      await harness.team.dispatch(async () => {});
    }
    const after = store.loadTopology(graphId)!;
    assert.ok(after.nodes["n_helper"], "create 意图必须落图");
    assert.equal(after.nodes["n_helper"]!.overrides.label, "helper", "configure 意图必须落图");
    assert.ok(
      Object.values(after.edges).some((edge) => edge.from === "A" && edge.to === "n_helper"),
      "wire 意图必须落图",
    );
    assert.notDeepEqual(store.getRevisionInfo(graphId), before, "合法批次必须推进图修订");
  } finally {
    await harness.close();
  }
});

// ── G22：真实 daemon 中央调度泵 ─────────────────────────────

class FakePiSession implements PiSessionLike {
  private text = "";
  private readonly listeners = new Set<(event: unknown) => void>();
  private readonly args: PiSessionCreateArgs;
  private readonly handler: (args: PiSessionCreateArgs) => Promise<string>;

  constructor(
    args: PiSessionCreateArgs,
    handler: (args: PiSessionCreateArgs) => Promise<string>,
  ) {
    this.args = args;
    this.handler = handler;
  }

  subscribe(listener: (event: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async run(): Promise<void> {
    this.text = await this.handler(this.args);
    for (const listener of this.listeners) {
      listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: this.text } });
    }
  }

  async prompt(): Promise<void> {
    await this.run();
  }

  async sendUserMessage(): Promise<void> {
    await this.run();
  }

  async abort(): Promise<void> {
    /* 测试会话无需真正中断 */
  }

  dispose(): void {
    /* no-op */
  }

  getLastAssistantText(): string | undefined {
    return this.text;
  }

  getSessionStats(): {
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total?: number };
    cost: number;
  } {
    return { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };
  }

  getActiveToolNames(): string[] {
    return this.args.customTools.map((tool) => tool.name);
  }
}

async function callPiTool(
  tools: PiSessionCreateArgs["customTools"],
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `指挥官治理回合缺少工具 ${name}`);
  const result = await (tool as unknown as FakeTool).execute(
    `pi-${name}`,
    args,
    undefined,
    undefined,
    {},
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.ok(!text.startsWith("ERROR:"), `${name} 失败：${text}`);
  return JSON.parse(text) as Record<string, unknown>;
}

test("G22：真实 daemon 中央调度泵领取助手与指挥官回合并广播 governance_changed", async () => {
  const ws = tmp("calcite-gov-g22-");
  seedGraph(ws);
  const piToolsSeen: string[][] = [];
  const piSessionFactory = async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
    piToolsSeen.push(args.customTools.map((tool) => tool.name));
    return new FakePiSession(args, async () => {
      const inspected = await callPiTool(args.customTools, "inspectScope", {});
      const members = inspected.members as Array<{ memberRef: string; key: { nodeUid: string } }>;
      const worker = members.find((member) => member.key.nodeUid === "wA");
      assert.ok(worker, "指挥官回合应看到直属工作节点 wA");
      await callPiTool(args.customTools, "updatePlan", {
        goals: [{ id: "cg", title: "执行子任务" }],
        steps: [{
          id: "cw1",
          goalId: "cg",
          needs: [],
          expected: "证据",
          assigneeRef: worker!.memberRef,
        }],
      });
      return "指挥官治理回合完成";
    });
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    copilotRunner: {
      async createSession(deps) {
        return new FakeSession(deps.tools as unknown as FakeTool[], governanceHandler({})) as never;
      },
    },
    piSessionFactory,
  });
  assert.ok(daemon.governance instanceof GovernanceRuntime,
    "bootstrap 必须装配并暴露治理中央调度泵");
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const unsubscribe = daemon.eventHub.subscribeGraph(graphId, (event) => {
    events.push(event as unknown as { type: string; data?: Record<string, unknown> });
  });
  const team = await daemon.teams.forDomain(domain);
  try {
    const created = await daemon.router.dispatch({
      id: 1,
      method: "assistant.create_thread",
      params: { graphId, title: "G22 真实调度" },
    });
    assert.ok("result" in created, `创建助手线程失败：${JSON.stringify(created)}`);
    const threadId = (created.result as { threadId: string }).threadId;

    const started = await daemon.router.dispatch({
      id: 2,
      method: "governance.start",
      params: {
        ...domain,
        threadId,
        objective: "完成核验",
        criteria,
        limits,
        deadlineMs: Date.now() + 120_000,
        mode: "bounded",
        policy,
        idempotencyKey: "g22-start",
      },
    });
    assert.ok("result" in started, `governance.start 失败：${JSON.stringify(started)}`);

    // 不手动调用 team.dispatch：助手回合与指挥官回合都必须由 bootstrap 的中央调度泵领取。
    const deadline = Date.now() + 20_000;
    let child: G.Order | undefined;
    while (Date.now() < deadline) {
      const snapshot = team.snapshot();
      const root = [...snapshot.orders.values()].map((write) => write.order)
        .find((order) => !order.parent);
      const children = [...snapshot.orders.values()].map((write) => write.order)
        .filter((order) => root !== undefined && order.parent?.orderId === root.id);
      child = children[0];
      const rootSteps = root === undefined ? 0 : (snapshot.orders.get(root.id)?.steps.length ?? 0);
      if (child !== undefined && (snapshot.orders.get(child.id)?.steps.length ?? 0) > 0 &&
          rootSteps > 0) {
        break;
      }
      await delay(25);
    }
    assert.ok(child, "中央调度泵未领取助手回合/委派子任务");
    const finalState = team.snapshot();
    const rootOrder = [...finalState.orders.values()].map((write) => write.order)
      .find((order) => !order.parent);
    assert.ok(rootOrder, "缺少根任务");
    const rootWrite = finalState.orders.get(rootOrder!.id);
    assert.ok(rootWrite && rootWrite.steps.length === 1, "助手治理回合应写入根计划");
    const childWrite = finalState.orders.get(child!.id);
    assert.ok(childWrite && childWrite.steps.length === 1,
      "指挥官治理回合应通过治理工具写入计划");
    assert.equal(child!.assignee.kind, "commander");
    assert.equal(child!.assignee.kind === "commander" ? child!.assignee.nodeUid : "", "A");

    assert.ok(piToolsSeen.length > 0, "指挥官回合没有进入真实 Pi 执行器");
    for (const name of GOVERNANCE_TOOL_NAMES) {
      assert.ok(piToolsSeen[0]!.includes(name), `指挥官 Pi 回合缺少治理工具 ${name}`);
    }

    const changed = events
      .filter((event) => event.type === "governance_changed")
      .map((event) => event.data ?? {});
    assert.ok(changed.length >= 2, "应收到多次 governance_changed（提交后通知）");
    assert.ok(changed.some((data) => data.orderId === child!.id),
      "子任务提交后必须广播 governance_changed");
    const seqs = changed.map((data) => Number(data.seq)).filter((seq) => Number.isSafeInteger(seq));
    assert.ok(seqs.length >= 2);
    assert.ok(Math.max(...seqs) >= 2);
    assert.ok(seqs.every((seq) => seq >= 1));
  } finally {
    unsubscribe();
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22 证据链：指挥官仅凭 runStep 回执 ref 与完成消息里的 runId 完成验收和报告", async () => {
  const ws = tmp("calcite-gov-evidence-");
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: graphId, name: graphId, version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {},
  };
  graph.nodes.A = {
    uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
    overrides: { authority: { role: "commander", commanderId: "A", level: 1 } },
  };
  graph.nodes.wA = {
    uid: "wA", primitive: "source", lifecycle: "active", execMode: "active",
    overrides: {
      label: "wA",
      authority: { role: "worker", ownerCommanderId: "A" },
      source: { active: true, supply: "infinite", defaultContent: "证据输出" },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });

  const trace = {
    planned: false,
    ran: false,
    runId: "",
    completionMessageSeen: false,
    reviewed: false,
    reported: false,
  };
  const piSessionFactory = async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
    return new FakePiSession(args, async () => {
      if (!trace.planned) {
        const inspected = await callPiTool(args.customTools, "inspectScope", {});
        const members = inspected.members as Array<{ memberRef: string; key: { nodeUid: string } }>;
        const worker = members.find((member) => member.key.nodeUid === "wA");
        assert.ok(worker, "指挥官回合缺少直属工作节点 wA");
        await callPiTool(args.customTools, "updatePlan", {
          goals: [{ id: "cg", title: "执行子任务" }],
          steps: [{ id: "cw1", goalId: "cg", needs: [], expected: "证据", assigneeRef: worker!.memberRef }],
        });
        trace.planned = true;
        return "计划已提交";
      }
      if (!trace.ran) {
        const inspected = await callPiTool(args.customTools, "inspectScope", {});
        const members = inspected.members as Array<{ memberRef: string; key: { nodeUid: string } }>;
        const worker = members.find((member) => member.key.nodeUid === "wA");
        assert.ok(worker);
        const receipt = await callPiTool(args.customTools, "runStep", {
          stepId: "cw1",
          target: { mode: "run_single_node", memberRef: worker!.memberRef },
        });
        assert.equal(typeof receipt.ref, "string", "runStep 回执必须直接给出运行编号");
        assert.match(String(receipt.ref), /^run-g-/);
        assert.equal(receipt.ref, actionRunId(domain, String(receipt.actionId)),
          "回执 ref 必须与宿主派生运行编号一致");
        trace.runId = String(receipt.ref);
        trace.ran = true;
        return "已启动工作节点";
      }
      if (!trace.reviewed) {
        // 新回合只有宿主注入的工具与未消费消息；runId 与归档产物摘要都必须从 inspectScope 读到。
        const inspected = await callPiTool(args.customTools, "inspectScope", {});
        const messages = (inspected.messages ?? []) as Array<{
          runId?: string;
          payload?: { kind?: string; runId?: string;
            artifacts?: Array<{ runId: string; status: string; digest: string; path: string; head: string }> };
        }>;
        const completion = messages.find((message) =>
          message.payload?.kind === "run" && message.payload.runId === trace.runId);
        assert.ok(completion, "运行完成消息必须带 runId，并通过 inspectScope 暴露给模型");
        const inMessage = completion.payload?.artifacts?.find(item => item.runId === trace.runId);
        assert.ok(inMessage, "运行完成消息必须携带归档产物摘要");
        assert.equal(inMessage.status, "completed");
        assert.match(inMessage.path, /\.calcite\/graphs\/gov_assistant\/archive/);
        assert.ok(inMessage.head.includes("证据输出"), "摘要开头必须来自真实产物");
        const inScope = (inspected.artifacts ?? []) as Array<{ runId: string; digest: string; head: string }>;
        const evidence = inScope.find(item => item.runId === trace.runId);
        assert.ok(evidence, "inspectScope 必须直接返回归档产物摘要");
        assert.match(evidence.digest, /^[0-9a-f]{64}$/);
        trace.completionMessageSeen = true;
        try {
          await callPiTool(args.customTools, "reviewStep", {
            stepId: "cw1",
            runId: trace.runId,
            decision: { kind: "accept" },
          });
          trace.reviewed = true;
        } catch {
          return "等待受管运行完成";
        }
        return "已验收运行";
      }
      if (!trace.reported) {
        await callPiTool(args.customTools, "report", {
          final: true,
          summary: "子任务证据完成",
          proofs: [{ criterionId: "proof", ref: trace.runId }],
        });
        trace.reported = true;
        return "子报告已提交";
      }
      return "指挥官回合完成";
    });
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    piSessionFactory,
  });
  assert.ok(daemon.governance instanceof GovernanceRuntime);
  const team = await daemon.teams.forDomain(domain);
  try {
    const created = await daemon.router.dispatch({
      id: 1,
      method: "assistant.create_thread",
      params: { graphId, title: "证据链" },
    });
    assert.ok("result" in created, `创建助手线程失败：${JSON.stringify(created)}`);
    const threadId = (created.result as { threadId: string }).threadId;

    team.issue("evidence-root", threadId, "A", "完成证据链", criteria, limits, Date.now() + 120_000);
    // team.issue 是宿主侧直接开单（不经 RPC publish）；显式唤醒中央泵登记该域。
    daemon.governance.wake(domain);

    const deadline = Date.now() + 30_000;
    let write = team.snapshot().orders.get("evidence-root");
    while (Date.now() < deadline) {
      write = team.snapshot().orders.get("evidence-root");
      if (write?.order.status === "awaiting_review" && write.order.activeReportId) break;
      await delay(25);
    }
    assert.ok(trace.planned && trace.ran, "指挥官必须通过治理工具完成计划与运行");
    assert.ok(trace.completionMessageSeen, "运行完成消息未携带 runId 或未注入回合");
    assert.ok(trace.reviewed && trace.reported, "指挥官必须验收运行并提交报告");
    assert.ok(write, "缺少根任务");
    assert.equal(write!.order.status, "awaiting_review", "报告提交后任务应等待上级验收");
    const report = team.snapshot().reports.get(write!.order.activeReportId!);
    assert.ok(report, "缺少已提交报告");
    assert.equal(report!.proofs[0]?.ref, trace.runId, "报告证据必须引用真实 runId");
    assert.equal(report!.proofs[0]?.runId, trace.runId, "运行证据必须固化为 runId");
    assert.ok(daemon.controller.runList().some((run) => String(run.runId) === trace.runId),
      "runId 必须对应真实受管运行记录");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22：autorder 开单后中央泵自动跑完指挥官计划、受管运行、报告与用户签收", async () => {
  const ws = tmp("calcite-gov-g22-full-");
  // 受管运行的目标必须是只读工作节点：用 source 节点避免模型预检，同时保留真实 run/archive 链路。
  const graph: GraphTopologyDef = {
    schemaVersion: 2, id: graphId, name: graphId, version: 1, profileTags: [],
    maxLoopCount: 3, blackboard: {}, edges: {}, nodes: {},
  };
  graph.nodes.A = {
    uid: "A", primitive: "worker", prefabId: "builtin:commander", lifecycle: "active", execMode: "active",
    overrides: { authority: { role: "commander", commanderId: "A", level: 1 } },
  };
  graph.nodes.wA = {
    uid: "wA", primitive: "source", lifecycle: "active", execMode: "active",
    overrides: {
      label: "wA",
      authority: { role: "worker", ownerCommanderId: "A" },
      source: { active: true, supply: "infinite", defaultContent: "证据输出" },
    },
  };
  new GraphPackageStore(ws).commitVersion(graph, { timestamp: 1 });

  const trace = {
    chatTurns: 0,
    childReportId: "",
    rootReportSubmitted: false,
  };
  const commander = {
    planned: false,
    ran: false,
    runId: "",
    reviewed: false,
    reported: false,
  };
  const piToolsSeen: string[][] = [];
  const piSessionFactory = async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
    piToolsSeen.push(args.customTools.map((tool) => tool.name));
    return new FakePiSession(args, async () => {
      if (!commander.planned) {
        const inspected = await callPiTool(args.customTools, "inspectScope", {});
        const members = inspected.members as Array<{ memberRef: string; key: { nodeUid: string } }>;
        const worker = members.find((member) => member.key.nodeUid === "wA");
        assert.ok(worker, "指挥官回合缺少直属工作节点 wA");
        await callPiTool(args.customTools, "updatePlan", {
          goals: [{ id: "cg", title: "执行子任务" }],
          steps: [{
            id: "cw1",
            goalId: "cg",
            needs: [],
            expected: "证据",
            assigneeRef: worker!.memberRef,
          }],
        });
        commander.planned = true;
        return "计划已提交";
      }
      if (!commander.ran) {
        const inspected = await callPiTool(args.customTools, "inspectScope", {});
        const members = inspected.members as Array<{ memberRef: string; key: { nodeUid: string } }>;
        const worker = members.find((member) => member.key.nodeUid === "wA");
        assert.ok(worker);
        const receipt = await callPiTool(args.customTools, "runStep", {
          stepId: "cw1",
          target: { mode: "run_single_node", memberRef: worker!.memberRef },
        });
        const actionId = String(receipt.actionId ?? "");
        assert.ok(actionId.length > 0, "runStep 回执必须带动作编号");
        assert.equal(receipt.ref, actionRunId(domain, actionId),
          "runStep 回执必须直接回传 runId（ref），模型不应自己推算哈希");
        commander.runId = String(receipt.ref);
        commander.ran = true;
        return "已启动工作节点";
      }
      if (!commander.reviewed) {
        try {
          await callPiTool(args.customTools, "reviewStep", {
            stepId: "cw1",
            runId: commander.runId,
            decision: { kind: "accept" },
          });
          commander.reviewed = true;
        } catch {
          return "等待受管运行完成";
        }
        // 每回合只允许一次治理写入：验收成功后结束本回合，报告留到下一回合。
        return "已验收运行";
      }
      if (!commander.reported) {
        await callPiTool(args.customTools, "report", {
          final: true,
          summary: "子任务证据完成",
          proofs: [{ criterionId: "proof", ref: commander.runId }],
        });
        commander.reported = true;
        return "子报告已提交";
      }
      return "指挥官回合完成";
    });
  };

  const assistantHandler: SessionHandler = async (tools, input) => {
    const state = parseGovernanceState(input);
    if (!state) {
      trace.chatTurns++;
      if (input.includes("开成治理根任务")) {
        await callTool(tools, "governance_start", "chat-start", {
          objective: "完成核验并交付",
          criteria,
          limits: { ...limits, maxIdleTurns: 20 },
          mode: "bounded",
          policy: { ...policy, humanFinalReview: false },
        });
        return "已开单";
      }
      return "用户回复";
    }
    if (state.pendingRequests.length > 0) {
      const request = state.pendingRequests[0]!;
      await callTool(tools, "governance_decide", `decide-${request.id}`, {
        requestId: request.id,
        outcome: "approve",
        reason: "同意",
      });
      return "已决定申请";
    }
    if (state.childReports.length > 0) {
      const child = state.childReports[0]!;
      await callTool(tools, "governance_sign", `sign-${child.report.id}`, {
        orderId: child.orderId,
        reportId: child.report.id,
        decision: { kind: "accept" },
      });
      trace.childReportId = child.report.id;
      return "已验收子报告";
    }
    const claim = state.claim;
    if (claim.assignee.kind !== "assistant") return "非本会话回合";
    if (claim.steps.length === 0) {
      const commanderMember = state.members.find((member) => member.commanderId !== null);
      assert.ok(commanderMember, "助手根缺少直属指挥官");
      await callTool(tools, "governance_plan", "plan-1", {
        handoff: { strategy:"根任务先收集证据再验收", next:"委派核对" },
        goals: [{ id: "g1", title: "完成根目标" }],
        steps: [{
          id: "s1",
          goalId: "g1",
          needs: [],
          expected: "子任务证据",
          assigneeRef: commanderMember!.memberRef,
        }],
      });
      return "根计划已提交";
    }
    const ready = claim.steps.find((step) => step.status === "ready");
    if (ready) {
      assert.match(JSON.stringify(claim.mission),/根任务先收集证据再验收/);
      const history = await callTool(tools,"governance_view","read-journal",{journal:true});
      assert.match(JSON.stringify(history),/委派核对/);
      await callTool(tools, "governance_delegate", "delegate-1", {
        stepId: ready.id,
        objective: claim.objective,
        criteria,
        limits: {
          costMicros: 600,
          maxNodes: 4,
          maxDepth: 1,
          parallelism: 1,
          maxAttempts: 2,
          maxIdleTurns: 12,
        },
      });
      return "已委派指挥官";
    }
    if (!trace.rootReportSubmitted &&
        claim.steps.every((step) => step.status === "accepted" || step.status === "void")) {
      assert.ok(trace.childReportId, "缺少已验收子报告引用");
      await callTool(tools, "governance_report", "report-1", {
        final: true,
        summary: "根任务完成",
        proofs: [{ criterionId: claim.criteria[0]!.id, ref: trace.childReportId }],
      });
      trace.rootReportSubmitted = true;
      return "根报告已提交";
    }
    return "治理回合完成";
  };

  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    // 生产默认：不传 governancePump，中央调度泵自动领取。
    copilotRunner: {
      async createSession(deps) {
        return new FakeSession(deps.tools as unknown as FakeTool[], assistantHandler) as never;
      },
    },
    piSessionFactory,
  });
  assert.ok(daemon.governance instanceof GovernanceRuntime,
    "生产默认路径必须装配治理中央调度泵");
  const team = await daemon.teams.forDomain(domain);
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const unsubscribe = daemon.eventHub.subscribeGraph(graphId, (event) => {
    events.push(event as unknown as { type: string; data?: Record<string, unknown> });
  });
  try {
    const created = await daemon.router.dispatch({
      id: 1,
      method: "assistant.create_thread",
      params: { graphId, title: "autorder 根任务" },
    });
    assert.ok("result" in created, `创建助手线程失败：${JSON.stringify(created)}`);
    const threadId = (created.result as { threadId: string }).threadId;

    // 用户只发这一条消息并选择 autorder；之后全部由中央调度泵推进。
    const sent = await daemon.router.dispatch({
      id: 2,
      method: "assistant.send_message",
      params: {
        graphId,
        threadId,
        content: "请把目标开成治理根任务：完成核验并交付。",
        permissionTier: "autorder",
      },
    });
    assert.ok("result" in sent, `assistant.send_message 失败：${JSON.stringify(sent)}`);

    const deadline = Date.now() + 60_000;
    let rootId = "";
    while (Date.now() < deadline) {
      const snapshot = team.snapshot();
      const root = [...snapshot.orders.values()].map((write) => write.order)
        .find((order) => !order.parent);
      if (root !== undefined) {
        rootId = root.id;
        if (root.status === "awaiting_review" && root.activeReportId) break;
      }
      await delay(25);
    }
    assert.ok(rootId, "autorder 未创建根任务");
    const awaiting = team.snapshot().orders.get(rootId)!.order;
    assert.equal(awaiting.status, "awaiting_review", "根任务应自行推进到待用户签收");
    assert.equal(trace.chatTurns, 1, "除开单消息外用户不应再发消息");
    assert.ok(commander.reviewed && commander.reported, "指挥官应完成运行验收与报告");
    assert.ok(trace.childReportId.length > 0, "助手应验收子报告");
    assert.ok(daemon.controller.runList().some((run) => String(run.runId).startsWith("run-g-")),
      "应存在真实受管运行记录");

    const viewRes = await daemon.router.dispatch({
      id: 3,
      method: "governance.view",
      params: { ...domain, orderId: rootId },
    });
    assert.ok("result" in viewRes, `governance.view 失败：${JSON.stringify(viewRes)}`);
    const view = viewRes.result as G.View;
    const order = view.orders.find((item) => item.id === rootId);
    const pending = view.pending.find((item) => item.orderId === rootId);
    assert.ok(order && pending, "根任务缺少待验收报告");

    const reviewed = await daemon.router.dispatch({
      id: 4,
      method: "governance.review",
      params: {
        ...domain,
        orderId: rootId,
        expectedRevision: order!.revision,
        idempotencyKey: "g22-user-sign",
        attempt: order!.attempt,
        reportId: pending!.report.id,
        reportSeq: pending!.report.seq,
        decision: { kind: "accept" },
      },
    });
    assert.ok("result" in reviewed, `用户签收失败：${JSON.stringify(reviewed)}`);
    assert.equal(team.snapshot().orders.get(rootId)!.order.status, "accepted");

    const changed = events.filter((event) => event.type === "governance_changed");
    assert.ok(changed.length >= 4, "根任务/委派/受管运行/报告提交都应广播 governance_changed");
    assert.ok(changed.some((event) => event.data?.orderId === rootId));
  } finally {
    unsubscribe();
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});



test("G22：助手线程的 model/provider 覆盖贯通治理回合与指挥官 Pi 会话", async () => {
  const ws = tmp("calcite-gov-model-override-");
  seedGraph(ws);
  const override = { provider: "opencode-go", model: "deepseek-v4.1-flash" };
  const runnerOverrides: Array<{ provider?: string; model?: string } | undefined> = [];
  const piOverrides: Array<{ provider?: string; model?: string } | undefined> = [];
  const piSessionFactory = async (args: PiSessionCreateArgs): Promise<PiSessionLike> => {
    piOverrides.push(args.modelOverride);
    return new FakePiSession(args, async () => "指挥官回合完成");
  };
  const daemon = await createCalciteDaemon({
    workspaceDir: ws,
    agentDir: join(ws, "agent"),
    port: 0,
    modelService: null,
    copilotRunner: {
      async createSession(deps) {
        runnerOverrides.push(deps.modelOverride);
        return new FakeSession(deps.tools as unknown as FakeTool[], async () => "收到") as never;
      },
    },
    piSessionFactory,
  });
  assert.ok(daemon.governance instanceof GovernanceRuntime);
  const team = await daemon.teams.forDomain(domain);
  try {
    const created = await daemon.router.dispatch({
      id: 1,
      method: "assistant.create_thread",
      params: { graphId, title: "模型覆盖" },
    });
    assert.ok("result" in created);
    const threadId = (created.result as { threadId: string }).threadId;
    // 用户对话先设定线程模型；之后的治理回合必须沿用，而不是退回默认模型。
    const sent = await daemon.router.dispatch({
      id: 2,
      method: "assistant.send_message",
      params: { graphId, threadId, content: "你好", modelOverride: override },
    });
    assert.ok("result" in sent, JSON.stringify(sent));
    assert.deepEqual(runnerOverrides.at(-1), override, "用户对话必须使用请求的模型");

    // 助手治理回合：root 由助手自己负责，领取后进入 AssistantService 治理回合。
    team.start(threadId, {
      objective: "模型覆盖治理",
      criteria,
      limits,
      deadlineMs: Date.now() + 60_000,
      mode: "bounded",
      policy: { ...policy, allowedPrefabIds: ["builtin:reader"] },
      idempotencyKey: "model-override-root",
    });
    daemon.governance.wake(domain);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && runnerOverrides.length < 2) await delay(20);
    await delay(100);
    assert.ok(runnerOverrides.length >= 2, "助手治理回合未进入会话工厂");
    assert.deepEqual(runnerOverrides.at(-1), override, "助手治理回合必须沿用线程模型");

    // 指挥官回合：root 签发给 A，Pi 会话必须拿到同一覆盖。
    team.issue("model-override-commander", threadId, "A", "指挥官模型覆盖", criteria, limits,
      Date.now() + 60_000, { ...policy, allowedPrefabIds: ["builtin:reader"] });
    daemon.governance.wake(domain);
    const piDeadline = Date.now() + 10_000;
    while (Date.now() < piDeadline && piOverrides.length === 0) await delay(20);
    assert.deepEqual(piOverrides[0], override, "指挥官 Pi 会话必须使用线程选择的模型");
  } finally {
    await daemon.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：preissue 只按单条 assistant message_end 的 usage 增量结算一次", async () => {
  const ws = tmp("calcite-gov-preissue-");
  try {
    const ledger = ModelCallLedger.open(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    let listener: ((event: unknown) => void) | undefined;
    const service = new AssistantService({
      workspaceDir: ws,
      store: new GraphPackageStore(ws),
      prefabs,
      sessionRunner: {
        async createSession() {
          return {
            subscribe(fn: (event: unknown) => void) {
              listener = fn;
              return () => { listener = undefined; };
            },
            async run() {
              const emit = (event: unknown): void => listener?.(event);
              // pi 会在每次 message_update 里带上 partial message 的累计 usage；
              // 这些事件绝不能被计费。
              emit({ type: "message_start", message: { id: "m1", role: "assistant",
                usage: { input: 9_999, output: 9_999, cacheRead: 9_999, cost: { total: 9 } } } });
              emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" },
                message: { id: "m1", role: "assistant",
                  usage: { input: 9_999, output: 9_999, cacheRead: 9_999, cost: { total: 9 } } } });
              // 一条 assistant 消息两条重复 message_end：只计一次。
              for (let round = 0; round < 2; round += 1) {
                emit({ type: "message_end", message: { id: "m1", role: "assistant", model: "m1",
                  usage: { input: 100, output: 10, cacheRead: 0, cost: { total: 0 } } } });
              }
              // 工具结果消息的 usage 不属于模型调用。
              emit({ type: "message_end", message: { id: "tool-1", role: "tool",
                usage: { input: 777, output: 777, cacheRead: 0, cost: { total: 9 } } } });
              // 同一用户回合的第二次真实模型调用：必须按增量累加。
              emit({ type: "message_end", message: { id: "m2", role: "assistant", model: "m1",
                usage: { input: 50, output: 5, cacheRead: 0, cost: { total: 0 } } } });
            },
            getActiveToolNames: () => [],
            getLastAssistantText: () => "ok",
            async dispose() {},
          } as never;
        },
      },
      modelCalls: ledger,
      sessionAllowanceMicros: 1_000_000,
      modelRates: { input: 1, output: 1 },
      maxOutputTokens: 64,
    });
    const thread = service.createThread("preissue_graph", "preissue");
    const result = await service.sendMessage("preissue_graph", thread.threadId, "你好");
    assert.equal(result.message?.content, "ok");

    const records = ledger.records().filter((record) => record.kind === "assistant-preissue");
    assert.equal(records.length, 1, "一个用户回合只预留一次");
    const record = records[0]!;
    assert.equal(record.state, "settled");
    assert.equal(record.usage?.inputTokens, 150, "message_update/重复回执/工具消息不得计入");
    assert.equal(record.usage?.outputTokens, 15);
    assert.equal(record.usage?.cacheReadTokens, 0);
    assert.equal(record.actualMicros, 165, "两个真实调用按增量各计一次");
    assert.equal(ledger.spentMicros(`session/${thread.threadId}`), 165);

    // 重复回执不再改变余额。
    const late = ledger.settle(record.callId, 999);
    assert.equal(late.changed, false);
    assert.equal(ledger.spentMicros(`session/${thread.threadId}`), 165);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("G22/M1：会话消费转入订单按本回合增量结算，不用线程累计重复计费", async () => {
  const ws = tmp("calcite-gov-transfer-");
  try {
    const ledger = ModelCallLedger.open(ws);
    const prefabs = new PrefabRegistry({ workspaceDir: ws });
    prefabs.loadAll();
    let listener: ((event: unknown) => void) | undefined;
    let starts = 0;
    let boundThreadId = "pending";
    const host: AssistantGovernanceHost = {
      domain: { rootGraphId: "transfer_graph", branchId: "main" },
      endpoint: { rootGraphId: "transfer_graph", branchId: "main", kind: "assistant", threadId: boundThreadId },
      start: () => ({ orderId: `order-${++starts}`, revision: 1 }),
      view: () => ({
        rootGraphId: "transfer_graph", branchId: "main", seq: 0, orders: [],
        goalsByOrder: {}, stepsByOrder: {}, pending: [], members: [], requests: [],
        balances: [], policies: {}, previews: {},
      }),
      dispatch: async () => ({ claimed: 0, handled: 0 }),
      reviewRoot: () => ({ actionId: "review", orderId: "order", revision: 1, outcome: "applied" as const }),
      authorizeStart: () => {},
    };
    const service: AssistantService = new AssistantService({
      workspaceDir: ws,
      store: new GraphPackageStore(ws),
      prefabs,
      sessionRunner: {
        async createSession(deps) {
          const tools = deps.tools as unknown as FakeTool[];
          return {
            subscribe(fn: (event: unknown) => void) {
              listener = fn;
              return () => { listener = undefined; };
            },
            async run() {
              const start = tools.find((tool) => tool.name === "governance_start");
              assert.ok(start, "治理绑定会话应暴露 governance_start");
              const started = await start.execute(`chat-start-${starts + 1}`, {
                objective: "会话消费转入",
                criteria,
                limits,
                mode: "bounded",
                policy: { ...policy, allowedPrefabIds: ["builtin:reader"] },
              }, undefined, undefined, {});
              const parsed = JSON.parse(toolText(started)) as { ok?: boolean };
              assert.equal(parsed.ok, true, toolText(started));
              listener?.({ type: "message_end", message: { id: `m-${starts}`, role: "assistant", model: "m",
                usage: { input: 100, output: 10, cacheRead: 0, cost: { total: 0 } } } });
            },
            getActiveToolNames: () => tools.map((tool) => tool.name),
            getLastAssistantText: () => "ok",
            async dispose() {},
          } as never;
        },
      },
      governance: {
        host: () => ({
          ...host,
          endpoint: { ...host.domain, kind: "assistant" as const, threadId: boundThreadId },
        }),
        autoSchedule: false,
      },
      modelCalls: ledger,
      sessionAllowanceMicros: 1_000_000,
      modelRates: { input: 1, output: 1 },
      maxOutputTokens: 64,
    });
    const thread = service.createThread("transfer_graph", "transfer");
    boundThreadId = thread.threadId;
    service.bindGovernance(thread.threadId, {
      ...host,
      endpoint: { ...host.domain, kind: "assistant", threadId: boundThreadId },
    });
    const r1 = await service.sendMessage("transfer_graph", thread.threadId, "开单 1");
    void r1;
    const r2 = await service.sendMessage("transfer_graph", thread.threadId, "开单 2");
    void r2;

    const transfers = ledger.transfers();
    const first = transfers["session-transfer/order-1"];
    const second = transfers["session-transfer/order-2"];
    assert.ok(first && second, "两个根任务都应承接本回合会话消费");
    assert.equal(first!.micros, 110, "第一回合按本回合 usage 增量转入");
    assert.equal(second!.micros, 110, "第二回合不得把第一回合再累计一次（否则 220）");
    assert.equal(ledger.transferredMicros("order-1"), 110);
    assert.equal(ledger.transferredMicros("order-2"), 110);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});
