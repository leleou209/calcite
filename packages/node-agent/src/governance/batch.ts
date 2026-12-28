/**
 * 指挥官治理批量派发（governance_dispatch_batch）解析与顺序执行器。
 *
 * 支持统一动作别名（organize/organizeScope、plan/updatePlan、delegate/issueOrder、
 * runStep、reviewStep、sign/review、decide/resolveRequest），预校验失败不消耗本回合写配额。
 */
import type { Governance as G } from "@calcite/contract";
import type {
  IssueOrderArgs,
  ReviewArgs,
  ReviewStepArgs,
  RunStepArgs,
} from "./types.ts";
import {
  IDENTITY_FIELDS,
  invalid,
  parseIntents,
  parseIssueOrder,
  parsePlan,
  parseResolveRequest,
  parseReview,
  parseReviewStep,
  parseRunStep,
  type LiveValidationContext,
} from "./validators.ts";

export const DEFAULT_MAX_BATCH_SIZE = 10;
export const MAX_BATCH_SIZE_CEILING = 20;

export type ParsedBatchAction =
  | { action: "organizeScope"; args: { intents: G.Intent[] } }
  | { action: "updatePlan"; args: G.PlanUpdate }
  | { action: "runStep"; args: RunStepArgs }
  | { action: "issueOrder"; args: IssueOrderArgs }
  | { action: "reviewStep"; args: ReviewStepArgs }
  | { action: "review"; args: ReviewArgs }
  | { action: "resolveRequest"; args: G.Resolution };

const ACTION_ALIAS_MAP: Readonly<Record<string, ParsedBatchAction["action"]>> = {
  organizeScope: "organizeScope",
  organize: "organizeScope",
  updatePlan: "updatePlan",
  plan: "updatePlan",
  issueOrder: "issueOrder",
  delegate: "issueOrder",
  runStep: "runStep",
  reviewStep: "reviewStep",
  review: "review",
  sign: "review",
  resolveRequest: "resolveRequest",
  decide: "resolveRequest",
};

export function parseBatchActions(
  raw: unknown,
  maxBatchSize: number,
  live?: LiveValidationContext,
): { actions: ParsedBatchAction[] } {
  const tool = "governance_dispatch_batch";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    invalid(tool, "参数必须是对象");
  }
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) invalid(tool, "参数必须是普通对象");
  const rec = raw as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (key !== "actions") {
      if (IDENTITY_FIELDS.has(key)) {
        invalid(tool, `不允许提供身份或回合字段「${key}」`);
      }
      invalid(tool, `参数包含未支持字段「${key}」`);
    }
  }
  if (!Object.hasOwn(rec, "actions") || !Array.isArray(rec.actions)) {
    invalid(tool, "缺少必填数组字段「actions」");
  }
  if (rec.actions.length < 1) invalid(tool, "actions 至少需要 1 项；请提交非空批次");
  if (rec.actions.length > maxBatchSize) {
    invalid(tool, `actions 不能超过 ${maxBatchSize} 项；请拆成更小的批次`);
  }

  let hasOrganize = false;
  let hasPlan = false;
  let sawDispatch = false;
  const seenStepIds = new Set<string>();
  const seenRequestIds = new Set<string>();
  const seenReviews = new Set<string>();
  const parsed: ParsedBatchAction[] = [];

  for (let i = 0; i < rec.actions.length; i += 1) {
    const item = rec.actions[i];
    const at = `actions[${i}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      invalid(tool, `${at} 必须是对象`);
    }
    const itemProto: unknown = Object.getPrototypeOf(item);
    if (itemProto !== Object.prototype && itemProto !== null) invalid(tool, `${at} 必须是普通对象`);
    const entry = item as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(entry)) {
      if (key !== "action" && key !== "args") {
        if (IDENTITY_FIELDS.has(key)) {
          invalid(tool, `${at} 不允许提供身份或回合字段「${key}」`);
        }
        invalid(tool, `${at} 包含未支持字段「${key}」`);
      }
    }
    if (!Object.hasOwn(entry, "action") || !Object.hasOwn(entry, "args")) {
      invalid(tool, `${at} 必须包含 action 与 args`);
    }
    const rawAction = typeof entry.action === "string" ? entry.action.trim() : "";
    const action = ACTION_ALIAS_MAP[rawAction];
    if (!action) {
      invalid(
        tool,
        `${at}.action 不受支持：「${String(entry.action)}」；` +
          "支持 organizeScope/organize, updatePlan/plan, runStep, issueOrder/delegate, reviewStep, review/sign, resolveRequest/decide",
      );
    }

    if (action === "organizeScope") {
      if (hasOrganize) invalid(tool, `${at} 重复包含 organizeScope；每批最多一次组织变更`);
      hasOrganize = true;
      parsed.push({ action, args: { intents: parseIntents(entry.args) } });
      continue;
    }
    if (action === "updatePlan") {
      if (hasPlan) invalid(tool, `${at} 重复包含 updatePlan；每批最多一次计划提交`);
      if (sawDispatch) invalid(tool, `${at} 的 updatePlan 必须排在 runStep / issueOrder 之前`);
      hasPlan = true;
      parsed.push({ action, args: parsePlan(entry.args) });
      continue;
    }
    if (action === "runStep") {
      const args = parseRunStep(entry.args);
      if (seenStepIds.has(args.stepId)) {
        invalid(tool, `${at} 与批内其他动作冲突：重复操作步骤「${args.stepId}」`);
      }
      seenStepIds.add(args.stepId);
      sawDispatch = true;
      parsed.push({ action, args });
      continue;
    }
    if (action === "issueOrder") {
      const args = parseIssueOrder(entry.args);
      if (seenStepIds.has(args.stepId)) {
        invalid(tool, `${at} 与批内其他动作冲突：重复操作步骤「${args.stepId}」`);
      }
      seenStepIds.add(args.stepId);
      sawDispatch = true;
      parsed.push({ action, args });
      continue;
    }
    if (action === "reviewStep") {
      const args = parseReviewStep(entry.args);
      if (seenStepIds.has(args.stepId)) {
        invalid(tool, `${at} 与批内其他动作冲突：重复操作步骤「${args.stepId}」`);
      }
      seenStepIds.add(args.stepId);
      parsed.push({ action, args });
      continue;
    }
    if (action === "review") {
      const args = parseReview(entry.args, live);
      const key = `${args.target.orderId}:${args.target.reportId}`;
      if (seenReviews.has(key)) {
        invalid(tool, `${at} 与批内其他动作冲突：重复批阅报告「${key}」`);
      }
      seenReviews.add(key);
      parsed.push({ action, args });
      continue;
    }
    const args = parseResolveRequest(entry.args, live);
    if (seenRequestIds.has(args.requestId)) {
      invalid(tool, `${at} 与批内其他动作冲突：重复决定申请「${args.requestId}」`);
    }
    seenRequestIds.add(args.requestId);
    parsed.push({ action, args });
  }
  return { actions: parsed };
}

export async function runBatchActions(
  port: G.CommanderPort,
  bound: G.TurnContext,
  actionId: string,
  actions: readonly ParsedBatchAction[],
): Promise<{
  ok: true;
  count: number;
  finalRevision: number;
  receipts: Array<{ index: number; action: ParsedBatchAction["action"]; receipt: G.Receipt }>;
}> {
  const receipts: Array<{ index: number; action: ParsedBatchAction["action"]; receipt: G.Receipt }> = [];
  let currentRevision = bound.revision;
  for (let i = 0; i < actions.length; i += 1) {
    const item = actions[i]!;
    const stepCtx: G.ToolCall = {
      ...bound,
      revision: currentRevision,
      actionId: `${actionId}/batch/${i}`,
    };
    let receipt: G.Receipt;
    switch (item.action) {
      case "organizeScope":
        receipt = await port.organizeScope(stepCtx, item.args.intents);
        break;
      case "updatePlan":
        receipt = await port.updatePlan(stepCtx, item.args);
        break;
      case "runStep":
        receipt = await port.runStep(stepCtx, item.args.stepId, item.args.target);
        break;
      case "issueOrder":
        receipt = await port.issueOrder(
          stepCtx,
          item.args.stepId,
          item.args.objective,
          item.args.criteria,
          item.args.limits as G.Limits,
          item.args.references,
        );
        break;
      case "reviewStep":
        receipt = await port.reviewStep(
          stepCtx,
          item.args.stepId,
          item.args.runId,
          item.args.decision,
        );
        break;
      case "review":
        receipt = await port.review(stepCtx, item.args.target, item.args.decision);
        break;
      case "resolveRequest":
        receipt = await port.resolveRequest(stepCtx, item.args);
        break;
    }
    receipts.push({ index: i, action: item.action, receipt });
    if (typeof receipt?.revision === "number" && receipt.revision > currentRevision) {
      currentRevision = receipt.revision;
    }
  }
  return { ok: true, count: receipts.length, finalRevision: currentRevision, receipts };
}
