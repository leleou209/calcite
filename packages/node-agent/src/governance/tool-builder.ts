/**
 * G16 · 指挥官治理工具集装配。
 */
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { canonicalJson, sha256Hex, type Governance as G } from "@calcite/contract";
import {
  GOVERNANCE_TOOL_NAMES,
  type GovernanceToolId,
  type GovernanceToolset,
  type GovernanceTurn,
} from "./types.ts";
import {
  HOST,
  invalid,
  parseIntents,
  parseIssueOrder,
  parsePlan,
  parseReport,
  parseRequestSupport,
  parseResolveRequest,
  parseReview,
  parseReviewStep,
  parseRunStep,
  type LiveValidationContext,
} from "./validators.ts";
import {
  cloneInbox,
  cloneTurnContext,
  parseBoardPost,
  parseInspect,
  parseQuery,
  parseWait,
} from "./validators-context.ts";
import {
  boardPostSchema,
  commanderBatchActionSchema,
  issueOrderSchema,
  organizeScopeSchema,
  planSchema,
  referenceHint,
  reportSchema,
  requestSupportSchema,
  resolveSchema,
  reviewArgsSchema,
  reviewStepSchema,
  runStepSchema,
} from "./schemas.ts";
import {
  DEFAULT_MAX_BATCH_SIZE,
  MAX_BATCH_SIZE_CEILING,
  parseBatchActions,
  runBatchActions,
  type ParsedBatchAction,
} from "./batch.ts";
import { snapshotPlan } from "./snapshot.ts";

type GovernanceTurnWithBatch = GovernanceTurn & {
  allowBatchDispatch?: boolean;
  maxBatchSize?: number;
};

const WRITE_COMMITTED_YIELD_HINT =
  "WRITE_COMMITTED: This turn's governance write is committed. Async workers and child orders execute ONLY AFTER you finish this turn. Do NOT call inspectScope or any write tool again — reply briefly and end your turn now.";

function buildTool<Args>(
  id: string,
  description: string,
  parameters: TSchema,
  parse: (raw: unknown) => Args,
  run: (args: Args) => Promise<unknown>,
  opts?: { appendWriteYieldHint?: boolean },
): ToolDefinition {
  return defineTool({
    name: id,
    label: id,
    description,
    parameters,
    prepareArguments: (raw: unknown) => parse(raw),
    async execute(_toolCallId, params) {
      const output = await run(parse(params));
      return {
        content: opts?.appendWriteYieldHint
          ? [
              { type: "text" as const, text: JSON.stringify(output) },
              { type: "text" as const, text: WRITE_COMMITTED_YIELD_HINT },
            ]
          : [{ type: "text" as const, text: JSON.stringify(output) }],
        details: output,
      };
    },
  }) as ToolDefinition;
}

/**
 * 构造一回合的治理工具集。宿主必须为每个回合重新调用；不得跨回合复用返回值。
 */
export function createGovernanceTools(turn: GovernanceTurn): GovernanceToolset {
  if (!turn || typeof turn !== "object") invalid(HOST, "治理回合不能为空");
  if (!turn.port || typeof turn.port !== "object") invalid(HOST, "缺少 CommanderPort");
  for (const id of GOVERNANCE_TOOL_NAMES) {
    if (typeof turn.port[id] !== "function") invalid(HOST, `CommanderPort 缺少方法 ${id}`);
  }

  const bound = cloneTurnContext(turn.ctx);
  const inbox = cloneInbox(turn.inbox);
  const actionId = `turn/${sha256Hex(canonicalJson({ ctx: bound, inbox }))}`;
  const liveCtx: LiveValidationContext = {
    children: turn.children,
    reports: turn.reports,
    requests: turn.requests,
  };

  let closed = false;
  let inFlight = false;
  let wrote = false;
  let postWriteInspectCount = 0;
  let boardSeq = 0;
  let closing: Promise<void> | undefined;

  const batchOpts = turn as GovernanceTurnWithBatch;
  const allowBatchDispatch =
    batchOpts.allowBatchDispatch === true ||
    (batchOpts.allowBatchDispatch !== false &&
      (turn.teamBrief !== undefined || turn.snapshot !== undefined || turn.missionCabinet !== undefined));
  const maxBatchSize =
    typeof batchOpts.maxBatchSize === "number" &&
    Number.isSafeInteger(batchOpts.maxBatchSize) &&
    batchOpts.maxBatchSize >= 1
      ? Math.min(batchOpts.maxBatchSize, MAX_BATCH_SIZE_CEILING)
      : DEFAULT_MAX_BATCH_SIZE;

  async function readContext(tool: string): Promise<G.TurnContext> {
    if (closed) {
      throw new Error(
        `${tool} 不可用：本回合已结束。治理工具不能跨回合复用或重放，请等待宿主注入下一回合。`,
      );
    }
    return { ...bound };
  }

  async function writeOnce(
    tool: GovernanceToolId,
    invoke: (ctx: G.ToolCall) => Promise<G.Receipt>,
  ): Promise<G.Receipt> {
    await readContext(tool);
    if (wrote) {
      throw new Error(
        `WRITE_COMMITTED: ${tool} 被拒绝：本回合已经提交过一次治理写入。每回合只允许一次写入，请立即停止调用工具并简短结束本回合，让异步步骤/子单推进。`,
      );
    }
    if (inFlight) {
      throw new Error(
        `${tool} 被拒绝：本回合已有写入正在执行，不能并发提交第二次写入。请等待当前写入返回。`,
      );
    }
    inFlight = true;
    try {
      const receipt = await invoke({ ...bound, actionId });
      wrote = true;
      return receipt;
    } finally {
      inFlight = false;
    }
  }

  async function executeBatch(actions: readonly ParsedBatchAction[]) {
    await readContext("governance_dispatch_batch");
    if (wrote) {
      throw new Error(
        "WRITE_COMMITTED: governance_dispatch_batch 被拒绝：本回合已经提交过一次治理写入。每回合只允许一次写入，请立即停止调用工具并简短结束本回合，让异步步骤/子单推进。",
      );
    }
    if (inFlight) {
      throw new Error(
        "governance_dispatch_batch 被拒绝：本回合已有写入正在执行，不能并发提交第二次写入。请等待当前写入返回。",
      );
    }
    inFlight = true;
    let partialApplied = false;
    try {
      const result = await runBatchActions(
        new Proxy(turn.port, {
          get(target, prop, receiver) {
            const val = Reflect.get(target, prop, receiver);
            if (typeof val !== "function") return val;
            return async (...args: unknown[]) => {
              const out = await (val as (...a: unknown[]) => Promise<unknown>).apply(target, args);
              partialApplied = true;
              return out;
            };
          },
        }),
        bound,
        actionId,
        actions,
      );
      wrote = true;
      return result;
    } catch (err) {
      if (partialApplied) wrote = true;
      throw err;
    } finally {
      inFlight = false;
    }
  }

  const tools: ToolDefinition[] = [
    buildTool(
      "inspectScope",
      "Read order, goals, steps, members, missionCabinet, ephemeralWorkers, inbox, messages, artifacts, acceptedWork (valid proof.ref values), and childReports. " +
        "Pass workerRef or workerRefs[] for member defaults/models, sections[] to filter top-level keys, or journal:true for order log.",
      Type.Object(
        {
          workerRef: Type.Optional(Type.String()),
          workerRefs: Type.Optional(Type.Array(Type.String())),
          sections: Type.Optional(Type.Array(Type.String())),
          journal: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      parseInspect,
      async ({ workerRef, workerRefs, sections, journal }) => {
        if (wrote) {
          const ctx = await readContext("inspectScope");
          postWriteInspectCount += 1;
          if (postWriteInspectCount >= 2) {
            throw new Error(
              "WRITE_COMMITTED: inspectScope 轮询已拦截——本回合写入已提交，同回合状态不会更新；请立即停止调用工具并结束本回合。",
            );
          }
          // Preserve read-only contract on the first post-write call while still returning
          // the compact yield-now payload so live commanders stop polling immediately.
          await turn.port.inspectScope(ctx, workerRef);
          return {
            turnWriteCommitted: true,
            status: "WRITE_COMMITTED_YIELD_NOW",
            message: WRITE_COMMITTED_YIELD_HINT,
          };
        }
        if (journal) {
          await readContext("inspectScope");
          if (!turn.readJournal) invalid("inspectScope", "宿主未提供工作日志");
          return { journal: turn.readJournal() };
        }
        if (workerRefs !== undefined) {
          const ctx = await readContext("inspectScope");
          const batchMembers: G.Member[] = [];
          for (const ref of workerRefs) {
            const list = await turn.port.inspectScope(ctx, ref);
            for (const m of list) batchMembers.push(m);
          }
          return { members: batchMembers };
        }
        const members = await turn.port.inspectScope(await readContext("inspectScope"), workerRef);
        if (workerRef !== undefined) return { members };
        const messages = (turn.messages ?? []).map((message) => ({
          id: message.id,
          from: message.from,
          orderId: message.orderId,
          attempt: message.attempt,
          ...(message.runId === undefined ? {} : { runId: message.runId }),
          payload: structuredClone(message.payload),
        }));
        const acceptedRuns = new Set(turn.acceptedWork?.runs ?? []);
        for (const step of turn.snapshot?.steps ?? []) {
          if (step.status === "accepted" && step.execution?.kind === "run") {
            acceptedRuns.add(step.execution.runId);
          }
        }
        const acceptedChildReports = [...new Set(turn.acceptedWork?.childReports ?? [])];
        const full: Record<string, unknown> = {
          orderId: bound.orderId,
          attempt: bound.attempt,
          teamBrief: turn.teamBrief,
          inbox,
          messages,
          ...(turn.threads ? { threads: structuredClone(turn.threads) } : {}),
          ...(turn.pendingChildThreads ? { pendingChildThreads: structuredClone(turn.pendingChildThreads) } : {}),
          ...(turn.returnedEscalations ? { returnedEscalations: structuredClone(turn.returnedEscalations) } : {}),
          ...(turn.mountedCabinets ? { mountedCabinets: structuredClone(turn.mountedCabinets) } : {}),
          ...(turn.boardMessages?.length ? { boardMessages: structuredClone(turn.boardMessages.slice(-15)) } : {}),
          ...(turn.requests ? { requests: structuredClone(turn.requests) } : {}),
          ...(turn.children ? { children: turn.children.map((o) => ({ id: o.id, status: o.status, attempt: o.attempt, revision: o.revision, activeReportId: o.activeReportId ?? null })) } : {}),
          artifacts: structuredClone(turn.artifacts ?? []),
          childReports: structuredClone(turn.childReports ?? []),
          members,
          acceptedWork: {
            runs: [...acceptedRuns],
            childReports: acceptedChildReports,
            note: "proof.ref 必须是已验收运行的 runId 或已验收子报告的 report id；" +
              "订单号、未验收/失败/中断的 run 与文件路径均不接受。",
          },
          ...snapshotPlan(turn, members),
        };
        if (sections !== undefined) {
          const picked: Record<string, unknown> = {};
          for (const key of sections) {
            if (Object.hasOwn(full, key)) picked[key] = full[key];
          }
          return picked;
        }
        return full;
      },
    ),
    buildTool(
      "listCapabilities",
      "Query prefabs available to this order; omit query or pass '' to list all. Read-only, repeatable.",
      Type.Object({ query: Type.Optional(Type.String()) }, { additionalProperties: false }),
      parseQuery,
      async ({ query }) =>
        turn.port.listCapabilities(await readContext("listCapabilities"), query),
    ),
    buildTool(
      "updatePlan",
      "Submit complete goals and steps (needs defaults to []; assigneeRef accepts memberRef, 'ephemeral:<label>', or 'pool:<prefabId|any>'). " +
        "Include handoff alone or with plan. Omit pending/ready steps to drop them. One write per turn.",
      planSchema,
      parsePlan,
      async (args) => writeOnce("updatePlan", (ctx) => turn.port.updatePlan(ctx, args)),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "organizeScope",
      "Submit non-empty closed intents: create/wire/configure. Prefer runStep target.ephemeral or pool:* for transient work. " +
        "Judges require an enabled inbound edge. One write per turn.",
      organizeScopeSchema,
      (raw) => ({ intents: parseIntents(raw) }),
      async (args) => writeOnce("organizeScope", (ctx) => turn.port.organizeScope(ctx, args.intents)),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "issueOrder",
      referenceHint + "Delegate a ready step to a direct commander with objective, criteria[{id,text}], optional partial limits. One write per turn.",
      issueOrderSchema,
      parseIssueOrder,
      async (args) =>
        writeOnce("issueOrder", (ctx) =>
          turn.port.issueOrder(ctx, args.stepId, args.objective, args.criteria, args.limits as G.Limits, args.references),
        ),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "runStep",
      "Run a ready step on persistent worker (target.memberRef), load-balanced pool ('pool:<prefabId|any>'), or ephemeral worker (target.ephemeral) without mutating the canvas. " +
        "Defaults to mode='run_single_node'. " + referenceHint + "One write per turn.",
      runStepSchema,
      parseRunStep,
      async (args) =>
        writeOnce("runStep", (ctx) => turn.port.runStep(ctx, args.stepId, args.target)),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "report",
      "Report upward: progress, proposal, help, milestone, or final (requires frozen criteria proofs and no unfinished steps). " +
        "proof.ref must come from inspectScope.acceptedWork. One write per turn.",
      reportSchema,
      parseReport,
      async (args) => writeOnce("report", (ctx) => turn.port.report(ctx, args)),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "review",
      "Review a direct child's final or non-final report. Final: accept or supplement/rework (with reason and criterionIds; verify inspectScope.childReports — structurally complete proofs do not mean verified). " +
        "Non-final: approve/revise/answer/acknowledge/hold_escalated. attempt/reportSeq/expectedRevision auto-fill when omitted. One write per turn.",
      reviewArgsSchema,
      (raw) => parseReview(raw, liveCtx),
      async (args) =>
        writeOnce("review", (ctx) => turn.port.review(ctx, args.target, args.decision)),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "reviewStep",
      "Review a worker step run (stepId, runId, decision). Check inspectScope.artifacts before accepting; rework incomplete/off-topic output with reason. One write per turn.",
      reviewStepSchema,
      parseReviewStep,
      async (args) =>
        writeOnce("reviewStep", (ctx) =>
          turn.port.reviewStep(ctx, args.stepId, args.runId, args.decision),
        ),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "requestSupport",
      "Submit request: budget{additionalMicros}, support{question}, or permission{requestedPrefabIds}; optional stepId. One write per turn.",
      requestSupportSchema,
      parseRequestSupport,
      async (args) => writeOnce("requestSupport", (ctx) => turn.port.requestSupport(ctx, args)),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "resolveRequest",
      "Decide pending child request: requestId, outcome (approve/reject/answer), reason. expectedRequestRevision and digest auto-fill when omitted. One write per turn.",
      resolveSchema,
      (raw) => parseResolveRequest(raw, liveCtx),
      async (args) => writeOnce("resolveRequest", (ctx) => turn.port.resolveRequest(ctx, args)),
      { appendWriteYieldHint: true },
    ),
    buildTool(
      "wait",
      "Wait for running stepIds until future timestamp untilMs. One write per turn.",
      Type.Object(
        {
          stepIds: Type.Array(Type.String()),
          untilMs: Type.Integer({ minimum: 1 }),
        },
        { additionalProperties: false },
      ),
      parseWait,
      async (args) => writeOnce("wait", (ctx) => turn.port.wait(ctx, args.stepIds, args.untilMs)),
      { appendWriteYieldHint: true },
    ),
  ];

  if (allowBatchDispatch) {
    tools.push(
      buildTool(
        "governance_dispatch_batch",
        `Execute 1..${maxBatchSize} non-conflicting governance actions in ONE turn (1 composite write). ` +
          "Exact args (no extra keys): updatePlan{goals:[{id,title}],steps:[{id,goalId,needs:[],expected,assigneeRef}]}; " +
          "runStep{stepId,target:{mode?:'run_single_node',memberRef?|ephemeral?:{prefabId,label,ownedPaths?},guidance?}}; " +
          "issueOrder{stepId,objective,criteria:[{id,text}]}; " +
          "reviewStep{stepId,runId,decision:{kind:'accept'|'rework',reason?}}; " +
          "review{orderId?,reportId?,target?,decision:{kind:'accept'|'rework',reason?,criterionIds?}}; " +
          "resolveRequest{requestId,outcome:'approve'|'reject'|'answer',reason}; organizeScope{intents:[...]}. " +
          "Stop calling tools & yield immediately once committed.",
        Type.Object(
          {
            actions: Type.Array(commanderBatchActionSchema, { minItems: 1, maxItems: maxBatchSize }),
          },
          { additionalProperties: false },
        ),
        (raw) => parseBatchActions(raw, maxBatchSize, liveCtx),
        async ({ actions }) => executeBatch(actions),
        { appendWriteYieldHint: true },
      ),
    );
  }

  const boardPoster =
    typeof turn.port.postBoardMessage === "function"
      ? (args: G.BoardPostInput) =>
          turn.port.postBoardMessage!({ ...bound, actionId: `${actionId}/board/${++boardSeq}` }, args)
      : typeof turn.postBoardMessage === "function"
        ? (args: G.BoardPostInput) => Promise.resolve(turn.postBoardMessage!(args))
        : undefined;

  if (boardPoster) {
    tools.push(
      buildTool(
        "boardPost",
        "Post a peer-to-peer coordination message to the shared mission board (supports @sibling, @nodeUid, @commanderId, @orderId, @parent, @all mentions). " +
          "Sender identity is injected by the host. Does NOT consume this turn's single structural write quota, so you may coordinate via boardPost alongside reads and one write.",
        boardPostSchema,
        parseBoardPost,
        async (args) => {
          await readContext("boardPost");
          return boardPoster(args);
        },
      ),
    );
  }

  const built = new Set(tools.map((tool) => tool.name));
  for (const id of GOVERNANCE_TOOL_NAMES) {
    if (!built.has(id)) throw new Error(`治理工具装配不完整：缺少 ${id}`);
  }

  return {
    tools,
    names: GOVERNANCE_TOOL_NAMES,
    actionId,
    get closed() {
      return closed;
    },
    get wrote() {
      return wrote;
    },
    async close() {
      if (closing) return closing;
      closed = true;
      closing = (async () => {
        if (turn.release) await turn.release();
      })();
      return closing;
    },
  };
}
