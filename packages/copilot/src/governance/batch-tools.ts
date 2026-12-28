/**
 * @calcite/copilot —— 助手根批量派工、直派步骤、留言板与中途纠偏工具。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseHandoff, parseTaskReferences, parseWorkerTuning, type Governance as G } from "@calcite/contract";
import type { AssistantGovernanceClaim, AssistantGovernanceHost, AssistantGovernanceToolDeps } from "./types.ts";
import {
  asArray,
  assistantBatchActionSchema,
  exact,
  fail,
  integer,
  isRecord,
  parseCriteria,
  parseDecision,
  parseEphemeralSpec,
  parseIntents,
  parseLimits,
  reviewStepParametersSchema,
  runStepParametersSchema,
  text,
  token,
} from "./validators.ts";
import { readGovernanceView, sameEndpoint, scopeGovernanceView } from "./view-projection.ts";

export const DEFAULT_MAX_BATCH_SIZE = 10;
export const MAX_BATCH_SIZE_CEILING = 20;

export function textResult(payload: unknown): { content: { type: "text"; text: string }[]; details: {} } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], details: {} };
}

export function errorResult(message: string): { content: { type: "text"; text: string }[]; details: {} } {
  return { content: [{ type: "text", text: `ERROR: ${message}` }], details: {} };
}

export function parsePlanInput(params: unknown, label = "governance_plan"): G.PlanUpdate {
  const row = exact(params, [], ["goals", "steps", "handoff"], label);
  const handoff = row.handoff === undefined ? undefined : parseHandoff(row.handoff);
  if (handoff && row.goals === undefined && row.steps === undefined) return { handoff };
  exact(params, ["goals", "steps"], ["handoff"], label);
  const goals = asArray(row.goals, "goals", 1, 32).map((item, i) => {
    const g = exact(item, ["id", "title"], [], `goals[${i}]`);
    return { id: token(g.id, `goals[${i}].id`, 128), title: text(g.title, `goals[${i}].title`, 240) };
  });
  if (new Set(goals.map((g) => g.id)).size !== goals.length) fail("goals 的 id 不能重复");
  const steps = asArray(row.steps, "steps", 1, 64).map((item, i) => {
    // 良性归范：needs 省略时默认为 []，避免无依赖步骤因漏写空数组失败。
    const s = exact(item, ["id", "goalId", "expected", "assigneeRef"], ["needs"], `steps[${i}]`);
    return {
      id: token(s.id, `steps[${i}].id`, 128),
      goalId: token(s.goalId, `steps[${i}].goalId`, 128),
      needs:
        s.needs === undefined
          ? []
          : asArray(s.needs, `steps[${i}].needs`, 0, 64).map((n, j) => token(n, `steps[${i}].needs[${j}]`, 128)),
      expected: text(s.expected, `steps[${i}].expected`, 2000),
      assigneeRef: token(s.assigneeRef, `steps[${i}].assigneeRef`, 256),
    };
  });
  return { goals, steps, ...(handoff ? { handoff } : {}) };
}

export function parseDelegateInput(params: unknown, label = "governance_delegate") {
  const row = exact(params, ["stepId", "objective", "criteria"], ["limits", "references"], label);
  return {
    stepId: token(row.stepId, "stepId", 128),
    objective: text(row.objective, "objective", 4000),
    criteria: parseCriteria(row.criteria),
    limits: row.limits === undefined ? undefined : parseLimits(row.limits),
    references: row.references === undefined ? undefined : parseTaskReferences(row.references),
  };
}

export function parseRunStepInput(params: unknown, label = "runStep"): { stepId: string; target: G.StepTarget } {
  const row = exact(params, ["stepId", "target"], [], label);
  const target = exact(
    row.target,
    [],
    ["memberRef", "ephemeral", "mode", "references", "temporary", "guidance"],
    `${label}.target`,
  );
  const mode = target.mode === undefined ? "run_single_node" : target.mode;
  if (mode !== "run_single_node" && mode !== "run_to_node") {
    fail(`${label}.target.mode 只允许 run_single_node / run_to_node`);
  }
  const ephemeral = target.ephemeral === undefined ? undefined : parseEphemeralSpec(target.ephemeral, `${label}.target.ephemeral`);
  const memberRef = target.memberRef === undefined ? undefined : token(target.memberRef, `${label}.target.memberRef`, 256);
  if (!ephemeral && memberRef === undefined) {
    fail(`${label}.target 缺少字段：memberRef（或提供 target.ephemeral 临时工人规格）`);
  }
  return {
    stepId: token(row.stepId, `${label}.stepId`, 128),
    target: {
      mode,
      ...(memberRef !== undefined ? { memberRef } : {}),
      ...(ephemeral !== undefined ? { ephemeral } : {}),
      ...(target.references !== undefined ? { references: parseTaskReferences(target.references) } : {}),
      ...(target.temporary !== undefined ? { temporary: parseWorkerTuning(target.temporary) } : {}),
      ...(target.guidance !== undefined ? { guidance: text(target.guidance, `${label}.target.guidance`, 4000) } : {}),
    },
  };
}

export function parseReviewStepInput(params: unknown, label = "reviewStep"): {
  stepId: string;
  runId: string;
  decision: G.Decision;
} {
  const row = exact(params, ["stepId", "runId", "decision"], [], label);
  return {
    stepId: token(row.stepId, `${label}.stepId`, 128),
    runId: token(row.runId, `${label}.runId`, 256),
    decision: parseDecision(row.decision),
  };
}

export function parseDecideInput(
  claim: AssistantGovernanceClaim,
  host: AssistantGovernanceHost,
  params: unknown,
  label = "governance_decide",
): G.Resolution {
  const row = exact(
    params,
    ["requestId", "outcome", "reason"],
    ["expectedRequestRevision", "digest", "references", "nextGuidance"],
    label,
  );
  const requestId = token(row.requestId, "requestId", 256);
  if (row.outcome !== "approve" && row.outcome !== "reject" && row.outcome !== "answer") {
    fail("outcome 只允许 approve / reject / answer");
  }
  const reason = text(row.reason, "reason", 4000);
  const record = claim.requests.find((item) => item.id === requestId);
  if (!record) fail("当前治理回合没有这份申请；请先 governance_view 确认");
  if (record.state !== "pending") fail("申请已决定或失效，不能重复决定");
  if (record.recipient === "user" || !sameEndpoint(record.recipient, host.endpoint)) {
    fail("该申请不是寻址到本助手根的，不能代决定");
  }
  if (row.expectedRequestRevision !== undefined) {
    const rev = integer(row.expectedRequestRevision, "expectedRequestRevision", 1, Number.MAX_SAFE_INTEGER);
    if (rev !== record.revision) {
      fail(`expectedRequestRevision=${rev} 与当前申请 revision=${record.revision} 不一致，请刷新后重试`);
    }
  }
  if (row.digest !== undefined) {
    const dig = token(row.digest, "digest", 256);
    if (dig !== record.digest) {
      fail("digest 与当前申请摘要不一致，请刷新 governance_view 后重试");
    }
  }
  return {
    requestId,
    expectedRequestRevision: record.revision,
    digest: record.digest,
    outcome: row.outcome,
    reason,
    ...(row.references !== undefined ? { references: parseTaskReferences(row.references) } : {}),
    ...(row.nextGuidance !== undefined ? { nextGuidance: text(row.nextGuidance, "nextGuidance", 1000) } : {}),
  };
}

export interface ParsedSignArgs {
  orderId: string;
  reportId: string;
  decision: G.Decision;
  expectedRevision?: number;
  attempt?: number;
  reportSeq?: number;
}

export function parseSignInput(params: unknown, label = "governance_sign"): ParsedSignArgs {
  if (isRecord(params) && Object.hasOwn(params, "target")) {
    const row = exact(params, ["target", "decision"], [], label);
    const t = exact(row.target, ["orderId", "reportId"], ["attempt", "reportSeq", "expectedRevision"], `${label}.target`);
    return {
      orderId: token(t.orderId, `${label}.target.orderId`, 256),
      reportId: token(t.reportId, `${label}.target.reportId`, 256),
      decision: parseDecision(row.decision),
      ...(t.expectedRevision !== undefined ? { expectedRevision: integer(t.expectedRevision, `${label}.target.expectedRevision`, 0, Number.MAX_SAFE_INTEGER) } : {}),
      ...(t.attempt !== undefined ? { attempt: integer(t.attempt, `${label}.target.attempt`, 1, Number.MAX_SAFE_INTEGER) } : {}),
      ...(t.reportSeq !== undefined ? { reportSeq: integer(t.reportSeq, `${label}.target.reportSeq`, 1, Number.MAX_SAFE_INTEGER) } : {}),
    };
  }
  const row = exact(params, ["orderId", "reportId", "decision"], ["expectedRevision"], label);
  return {
    orderId: token(row.orderId, "orderId", 256),
    reportId: token(row.reportId, "reportId", 256),
    decision: parseDecision(row.decision),
    ...(row.expectedRevision !== undefined
      ? { expectedRevision: integer(row.expectedRevision, "expectedRevision", 0, Number.MAX_SAFE_INTEGER) }
      : {}),
  };
}

export async function executeSignAction(
  claim: AssistantGovernanceClaim,
  host: AssistantGovernanceHost,
  stepCall: G.ToolCall,
  parsed: ParsedSignArgs,
): Promise<{ target: "child" | "root"; receipt: G.Receipt }> {
  const { orderId, reportId, decision } = parsed;
  const child = claim.children.find((order) => order.id === orderId);
  if (child) {
    const report = claim.reports.find((item) => item.id === reportId);
    if (!report || report.orderId !== child.id) fail("找不到该子任务的有效报告");
    if (report.final) {
      if (child.status !== "awaiting_review" || child.activeReportId !== reportId) {
        fail("子任务报告已变化，请刷新后再验收");
      }
    } else if (child.status !== "running") {
      fail("子任务不在运行中，无法批阅阶段交流");
    }
    if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== child.revision) {
      fail(`expectedRevision=${parsed.expectedRevision} 与子任务当前 revision=${child.revision} 不一致`);
    }
    if (parsed.attempt !== undefined && parsed.attempt !== child.attempt) {
      fail(`attempt=${parsed.attempt} 与子任务当前 attempt=${child.attempt} 不一致`);
    }
    if (parsed.reportSeq !== undefined && parsed.reportSeq !== report.seq) {
      fail(`reportSeq=${parsed.reportSeq} 与报告当前 seq=${report.seq} 不一致`);
    }
    const receipt = await claim.port.review(stepCall, {
      orderId: child.id,
      attempt: child.attempt,
      reportId,
      reportSeq: report.seq,
      expectedRevision: child.revision,
    }, decision);
    return { target: "child", receipt };
  }

  const full = await readGovernanceView(host);
  const scoped = scopeGovernanceView(full, host.endpoint);
  const root = scoped.roots.find((entry) => entry.order.id === orderId)?.order;
  if (!root) fail("该任务不是本会话的根任务或直属子任务");
  if (sameEndpoint(root.assignee, host.endpoint)) {
    fail("自任根任务由用户签收；助手只能提交报告，不能自我签收");
  }
  if (root.status !== "awaiting_review" || root.activeReportId !== reportId) {
    fail("根报告已变化或尚未进入待签收状态");
  }
  if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== root.revision) {
    fail(`expectedRevision=${parsed.expectedRevision} 与根任务当前 revision=${root.revision} 不一致`);
  }
  const report = scoped.pending.find((item) => item.orderId === orderId && item.report.id === reportId)?.report;
  if (!report) fail("找不到该根报告的有效记录");
  const receipt = await host.reviewRoot({
    target: {
      orderId,
      attempt: root.attempt,
      reportId,
      reportSeq: report.seq,
      expectedRevision: root.revision,
    },
    decision,
  });
  return { target: "root", receipt };
}

export interface BatchToolContext {
  deps: AssistantGovernanceToolDeps;
  maxBatchSize: number;
  requireClaim: () => AssistantGovernanceClaim;
  assertCanWrite: () => void;
  markWrite: () => void;
  setInFlight: (value: boolean) => void;
  markWroteOnPartial: () => void;
  call: (claim: AssistantGovernanceClaim, tool: string, toolCallId: string, revision?: number) => G.ToolCall;
}

export function buildAssistantBatchAndStepTools(ctx: BatchToolContext): {
  dispatchBatch: ToolDefinition;
  runStep: ToolDefinition;
  reviewStep: ToolDefinition;
  boardPost: ToolDefinition;
  steer: ToolDefinition;
} {
  const { deps, maxBatchSize, requireClaim, assertCanWrite, markWrite, setInFlight, markWroteOnPartial, call } = ctx;
  const { host } = deps;

  const runStep = defineTool({
    name: "governance_run_step",
    label: "执行工作步骤",
    description: "Run a ready step on memberRef or ephemeral {prefabId,label,model?,ownedPaths?} without mutating canvas.",
    parameters: runStepParametersSchema,
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim();
        assertCanWrite();
        const parsed = parseRunStepInput(params, "governance_run_step");
        const receipt = await claim.port.runStep(call(claim, "runStep", toolCallId), parsed.stepId, parsed.target);
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const reviewStep = defineTool({
    name: "governance_review_step",
    label: "验收工作步骤运行",
    description: "Accept or rework a completed step run (stepId, runId, decision) using real output/diff/exit code.",
    parameters: reviewStepParametersSchema,
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim();
        assertCanWrite();
        const parsed = parseReviewStepInput(params, "governance_review_step");
        const receipt = await claim.port.reviewStep(
          call(claim, "reviewStep", toolCallId),
          parsed.stepId,
          parsed.runId,
          parsed.decision,
        );
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const dispatchBatch = defineTool({
    name: "governance_dispatch_batch",
    label: "复合批量派工",
    description: `Run 1..${maxBatchSize} governance actions in ONE turn write.`,
    parameters: Type.Object({
      actions: Type.Array(assistantBatchActionSchema, { minItems: 1, maxItems: maxBatchSize }),
    }),
    async execute(toolCallId, params) {
      const receipts: Array<{ index: number; action: string; receipt: G.Receipt }> = [];
      try {
        const claim = requireClaim();
        assertCanWrite();
        const rawList = asArray(exact(params, ["actions"], [], "governance_dispatch_batch").actions, "actions", 1, maxBatchSize);
        let hasOrganize = false;
        let hasPlan = false;
        let sawDispatch = false;
        const seenSteps = new Set<string>();
        const seenRequests = new Set<string>();
        const seenReviews = new Set<string>();
        const parsed: Array<
          | { kind: "organize"; intents: G.Intent[] }
          | { kind: "plan"; plan: G.PlanUpdate }
          | { kind: "delegate"; input: ReturnType<typeof parseDelegateInput> }
          | { kind: "runStep"; input: ReturnType<typeof parseRunStepInput> }
          | { kind: "reviewStep"; input: ReturnType<typeof parseReviewStepInput> }
          | { kind: "sign"; input: ParsedSignArgs }
          | { kind: "decide"; resolution: G.Resolution }
        > = [];
        for (let i = 0; i < rawList.length; i += 1) {
          const entry = exact(rawList[i], ["action", "args"], [], `actions[${i}]`);
          const action = typeof entry.action === "string" ? entry.action.trim() : "";
          if (action === "organize" || action === "organizeScope") {
            if (hasOrganize) fail(`actions[${i}] 重复包含 organize；每批最多一次组织变更`);
            hasOrganize = true;
            parsed.push({ kind: "organize", intents: parseIntents(exact(entry.args, ["intents"], [], `actions[${i}].args`).intents) });
          } else if (action === "plan" || action === "updatePlan") {
            if (hasPlan) fail(`actions[${i}] 重复包含 plan；每批最多一次计划提交`);
            if (sawDispatch) fail(`actions[${i}] 的 plan 必须排在 delegate / runStep 之前`);
            hasPlan = true;
            parsed.push({ kind: "plan", plan: parsePlanInput(entry.args, `actions[${i}].args`) });
          } else if (action === "delegate" || action === "issueOrder") {
            const input = parseDelegateInput(entry.args, `actions[${i}].args`);
            if (seenSteps.has(input.stepId)) fail(`actions[${i}] 重复派发步骤 ${input.stepId}`);
            seenSteps.add(input.stepId);
            sawDispatch = true;
            parsed.push({ kind: "delegate", input });
          } else if (action === "runStep") {
            const input = parseRunStepInput(entry.args, `actions[${i}].args`);
            if (seenSteps.has(input.stepId)) fail(`actions[${i}] 重复派发步骤 ${input.stepId}`);
            seenSteps.add(input.stepId);
            sawDispatch = true;
            parsed.push({ kind: "runStep", input });
          } else if (action === "reviewStep") {
            const input = parseReviewStepInput(entry.args, `actions[${i}].args`);
            if (seenSteps.has(input.stepId)) fail(`actions[${i}] 重复操作步骤 ${input.stepId}`);
            seenSteps.add(input.stepId);
            parsed.push({ kind: "reviewStep", input });
          } else if (action === "sign" || action === "review") {
            const input = parseSignInput(entry.args, `actions[${i}].args`);
            const key = `${input.orderId}:${input.reportId}`;
            if (seenReviews.has(key)) fail(`actions[${i}] 重复批阅报告 ${key}`);
            seenReviews.add(key);
            parsed.push({ kind: "sign", input });
          } else if (action === "decide" || action === "resolveRequest") {
            const resolution = parseDecideInput(claim, host, entry.args, `actions[${i}].args`);
            if (seenRequests.has(resolution.requestId)) fail(`actions[${i}] 重复决定申请 ${resolution.requestId}`);
            seenRequests.add(resolution.requestId);
            parsed.push({ kind: "decide", resolution });
          } else {
            fail(`actions[${i}].action 不受支持：${action}`);
          }
        }
        setInFlight(true);
        let currentRevision = claim.ctx.revision;
        for (let i = 0; i < parsed.length; i += 1) {
          const item = parsed[i]!;
          const stepCall = call(claim, `batch_${item.kind}`, `${toolCallId}_${i}`, currentRevision);
          let receipt: G.Receipt;
          switch (item.kind) {
            case "organize":
              receipt = await claim.port.organizeScope(stepCall, item.intents);
              break;
            case "plan":
              receipt = await claim.port.updatePlan(stepCall, item.plan);
              break;
            case "delegate":
              receipt = await claim.port.issueOrder(
                stepCall,
                item.input.stepId,
                item.input.objective,
                item.input.criteria,
                item.input.limits as G.Limits,
                item.input.references,
              );
              break;
            case "runStep":
              receipt = await claim.port.runStep(stepCall, item.input.stepId, item.input.target);
              break;
            case "reviewStep":
              receipt = await claim.port.reviewStep(stepCall, item.input.stepId, item.input.runId, item.input.decision);
              break;
            case "sign":
              receipt = (await executeSignAction(claim, host, stepCall, item.input)).receipt;
              break;
            case "decide":
              receipt = await claim.port.resolveRequest(stepCall, item.resolution);
              break;
          }
          receipts.push({ index: i, action: item.kind, receipt });
          if (typeof receipt?.revision === "number" && receipt.revision > currentRevision) {
            currentRevision = receipt.revision;
          }
        }
        markWrite();
        return textResult({ ok: true, count: receipts.length, finalRevision: currentRevision, receipts });
      } catch (err) {
        if (receipts.length > 0) markWroteOnPartial();
        return errorResult(err instanceof Error ? err.message : String(err));
      } finally {
        setInFlight(false);
      }
    },
  });

  const boardPost = defineTool({
    name: "governance_board_post",
    label: "发布团队留言板消息",
    description: "Post board message (@all/@nodeUid/@orderId); free of write quota.",
    parameters: Type.Object({
      body: Type.String(),
      kind: Type.Optional(Type.Enum(["brief", "update", "handoff", "steer", "question", "verdict"])),
      orderId: Type.Optional(Type.String()),
      mentions: Type.Optional(Type.Array(Type.String())),
      attachments: Type.Optional(
        Type.Array(
          Type.Object({
            kind: Type.Enum(["file", "diff", "selection", "run", "proof"]),
            ref: Type.String(),
            label: Type.Optional(Type.String()),
          }),
        ),
      ),
    }),
    async execute(toolCallId, params) {
      try {
        if (!host.postBoardMessage) fail("宿主未提供共享留言板发帖能力");
        const row = exact(params, ["body"], ["kind", "orderId", "mentions", "attachments"], "governance_board_post");
        const body = text(row.body, "body", 8000);
        const kind =
          row.kind === undefined
            ? undefined
            : (row.kind as "brief" | "update" | "handoff" | "steer" | "question" | "verdict");
        const validKinds = new Set(["brief", "update", "handoff", "steer", "question", "verdict"]);
        if (kind !== undefined && !validKinds.has(kind)) fail(`kind 不合法：${String(kind)}`);
        const orderId = row.orderId === undefined ? undefined : token(row.orderId, "orderId", 256);
        const mentions =
          row.mentions === undefined
            ? undefined
            : asArray(row.mentions, "mentions", 0, 64).map((m, i) => token(m, `mentions[${i}]`, 128));
        const attachments =
          row.attachments === undefined
            ? undefined
            : asArray(row.attachments, "attachments", 0, 12).map((att, i) => {
                const a = exact(att, ["kind", "ref"], ["label"], `attachments[${i}]`);
                const attKind = String(a.kind) as "file" | "diff" | "selection" | "run" | "proof";
                if (!["file", "diff", "selection", "run", "proof"].includes(attKind)) {
                  fail(`attachments[${i}].kind 不合法`);
                }
                return {
                  kind: attKind,
                  ref: text(a.ref, `attachments[${i}].ref`, 512),
                  ...(a.label !== undefined ? { label: text(a.label, `attachments[${i}].label`, 200) } : {}),
                };
              });
        const res = await host.postBoardMessage({
          body,
          ...(kind !== undefined ? { kind } : {}),
          ...(orderId !== undefined ? { orderId } : {}),
          ...(mentions !== undefined ? { mentions } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          idempotencyKey: `assistant-board/${deps.turnId}/${toolCallId}`,
        });
        return textResult({ ok: true, result: res });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const steer = defineTool({
    name: "governance_steer",
    label: "向在途指挥官发送中途纠偏",
    description: "Steer active commander mid-flight.",
    parameters: Type.Object({ orderId: Type.String(), message: Type.String() }),
    async execute(_toolCallId, params) {
      try {
        if (!host.steerOrder) fail("宿主未提供中途纠偏能力");
        const row = exact(params, ["orderId", "message"], [], "governance_steer");
        const orderId = token(row.orderId, "orderId", 256);
        const message = text(row.message, "message", 4000);
        const res = await host.steerOrder({ orderId, message });
        return textResult({ ok: true, result: res });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  return { dispatchBatch, runStep, reviewStep, boardPost, steer };
}
