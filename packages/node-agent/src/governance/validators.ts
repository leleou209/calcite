/**
 * G16 · Pi 指挥官治理工具严格参数白名单校验与身份字段阻断。
 *
 * 保留全部安全不变量（身份字段/未知字段/访问器阻断），同时消除良性摩擦：
 * - 自动裁剪首尾空白；
 * - 将可选字段上的 `null` 归范为 `undefined`（兼容 DeepSeek 结构化输出，绝不放宽必填或身份字段）；
 * - `steps[i].needs` 省略时默认归范为 `[]`；
 * - 宿主已注入实时记录时，自动补齐省略的 `expectedRevision` / `expectedRequestRevision` / `digest`
 *   （显式提供时仍严格比对校验）；
 * - 支持 `runStep` 的 `target.ephemeral` / `pool:*` 派发与 `boardPost` 横向协商校验。
 */
import {
  NON_FINAL_DECISION_KINDS,
  parseEscalationLink,
  parseHandoff,
  parseTaskReferences,
  parseWorkerTuning,
  REPORT_KINDS,
  type Governance as G,
} from "@calcite/contract";
import type {
  IssueOrderArgs,
  ReviewArgs,
  ReviewStepArgs,
  RunStepArgs,
} from "./types.ts";

export const HOST = "宿主回合上下文";
const MAX_ITEMS = 1000;

/**
 * 身份与回合字段：模型一旦提交就整次拒绝。
 * 这些字段只能由宿主从 TurnContext 注入，绝不能出现在工具参数里。
 */
export const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  "actor",
  "orderId",
  "attempt",
  "lease",
  "revision",
  "actionId",
  "ctx",
  "turn",
  "turnContext",
  "toolCall",
  "rootGraphId",
  "branchId",
  "nodeUid",
  "chamberPath",
  "threadId",
  "commanderId",
  "ownerCommanderId",
  "assignee",
  "issuer",
]);

export interface LiveValidationContext {
  readonly children?: readonly G.Order[];
  readonly reports?: readonly G.Report[];
  readonly requests?: readonly G.RequestRecord[];
}

export function isOmitted(value: unknown): value is undefined | null {
  return value === undefined || value === null;
}

export function invalid(tool: string, detail: string): never {
  throw new Error(
    `${tool} 参数无效：${detail}。请按工具定义修改后重新提交；身份和回合字段只能由宿主注入。`,
  );
}

export function identityLeak(tool: string, field: string): never {
  throw new Error(
    `${tool} 参数无效：不允许提供身份或回合字段「${field}」。` +
      "actor、orderId、attempt、lease、revision、actionId 由宿主从当前回合注入，模型不得自报。",
  );
}

export function record(value: unknown, tool: string, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(tool, `${path} 必须是对象`);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid(tool, `${path} 必须是普通对象`);
  return value as Record<string, unknown>;
}

/**
 * 清理扁平联合 Schema 中未启用分支的 `null`/`undefined` 同级字段（兼容 DeepSeek 输出），
 * 同时对任何身份字段、访问器与 Schema 之外的未知字段零容忍。
 */
function stripFlattenedNullSiblings(
  value: Record<string, unknown>,
  schemaKeys: ReadonlySet<string>,
  requiredForBranch: readonly string[],
  tool: string,
  path: string,
): Record<string, unknown> {
  const requiredSet = new Set(requiredForBranch);
  const cleaned: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) invalid(tool, `${path}.${key} 不能是访问器`);
    const entry = descriptor.value;
    if (!schemaKeys.has(key)) {
      if (IDENTITY_FIELDS.has(key)) identityLeak(tool, key);
      invalid(tool, `${path} 包含未支持字段「${key}」`);
    }
    if (!requiredSet.has(key) && isOmitted(entry)) continue;
    cleaned[key] = entry;
  }
  return cleaned;
}

/** 清理嵌套对象中可选字段上的 `null`（交给 contract parser 前防止 DeepSeek `null` 触发误报）。 */
function cleanOptionalNullKeys(
  raw: unknown,
  optionalKeys: readonly string[],
): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return raw;
  const optSet = new Set(optionalKeys);
  const out: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(raw)) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !("value" in descriptor)) {
      out[key] = (raw as Record<string, unknown>)[key];
      continue;
    }
    if (optSet.has(key) && descriptor.value === null) continue;
    out[key] = descriptor.value;
  }
  return out;
}

function cleanTaskReferences(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  return raw.map((item) => cleanOptionalNullKeys(item, ["revision", "purpose"]));
}

/** 严格字段白名单：多余字段、缺失必填、访问器一律拒绝（身份字段优先报错；必填字段不接受 null）。 */
export function fields(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  tool: string,
  path: string,
  extraForbidden?: ReadonlySet<string>,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (!allowed.has(key)) {
      if (IDENTITY_FIELDS.has(key) || extraForbidden?.has(key)) identityLeak(tool, key);
      invalid(tool, `${path} 包含未支持字段「${key}」`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) invalid(tool, `${path}.${key} 不能是访问器`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key) || value[key] === undefined || value[key] === null) {
      invalid(tool, `${path} 缺少必填字段「${key}」`);
    }
  }
}

export function text(value: unknown, tool: string, path: string, allowEmpty = false): string {
  if (typeof value !== "string") invalid(tool, `${path} 必须是字符串`);
  const trimmed = value.trim();
  if (!allowEmpty && trimmed === "") invalid(tool, `${path} 不能为空`);
  return allowEmpty && trimmed === "" ? "" : trimmed;
}

export function boolean(value: unknown, tool: string, path: string): boolean {
  if (typeof value !== "boolean") invalid(tool, `${path} 必须是布尔值`);
  return value;
}

export function integer(value: unknown, tool: string, path: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    invalid(tool, `${path} 必须是大于等于 ${minimum} 的整数`);
  }
  return value;
}

export function list(value: unknown, tool: string, path: string, min: number, max = MAX_ITEMS): unknown[] {
  if (!Array.isArray(value)) invalid(tool, `${path} 必须是数组`);
  if (value.length < min) invalid(tool, `${path} 至少需要 ${min} 项；请提交非空数组`);
  if (value.length > max) invalid(tool, `${path} 不能超过 ${max} 项；请拆成更小的批次`);
  return value;
}

export function textList(
  value: unknown,
  tool: string,
  path: string,
  min: number,
  max = MAX_ITEMS,
): string[] {
  const seen = new Set<string>();
  return list(value, tool, path, min, max).map((item, index) => {
    const entry = text(item, tool, `${path}[${index}]`);
    if (seen.has(entry)) invalid(tool, `${path}[${index}] 重复：「${entry}」`);
    seen.add(entry);
    return entry;
  });
}

export function parsePlan(raw: unknown): G.PlanUpdate {
  const tool = "updatePlan";
  const value = record(raw, tool, "参数");
  const handoff = isOmitted(value.handoff)
    ? undefined
    : parseHandoff(cleanOptionalNullKeys(value.handoff, ["strategy", "decision", "next"]));
  if (handoff && isOmitted(value.goals) && isOmitted(value.steps)) {
    fields(value, ["handoff"], ["goals", "steps"], tool, "参数");
    return { handoff };
  }
  fields(value, ["goals", "steps"], ["handoff"], tool, "参数");

  const goalIds = new Set<string>();
  const goals = list(value.goals, tool, "goals", 0).map((item, index) => {
    const at = `goals[${index}]`;
    const goal = record(item, tool, at);
    fields(goal, ["id", "title"], [], tool, at);
    const id = text(goal.id, tool, `${at}.id`);
    if (goalIds.has(id)) invalid(tool, `${at}.id 重复：「${id}」`);
    goalIds.add(id);
    return { id, title: text(goal.title, tool, `${at}.title`) };
  });

  const stepIds = new Set<string>();
  const steps = list(value.steps, tool, "steps", 0).map((item, index) => {
    const at = `steps[${index}]`;
    const step = record(item, tool, at);
    // 良性归范：needs 省略或为 null 时默认为 []，避免无依赖步骤因漏写空数组报错。
    fields(step, ["id", "goalId", "expected", "assigneeRef"], ["needs"], tool, at);
    const id = text(step.id, tool, `${at}.id`);
    if (stepIds.has(id)) invalid(tool, `${at}.id 重复：「${id}」`);
    stepIds.add(id);
    const goalId = text(step.goalId, tool, `${at}.goalId`);
    const needs = isOmitted(step.needs) ? [] : textList(step.needs, tool, `${at}.needs`, 0);
    if (needs.includes(id)) invalid(tool, `${at}.needs 不能包含步骤自身「${id}」`);
    return {
      id,
      goalId,
      needs,
      expected: text(step.expected, tool, `${at}.expected`),
      assigneeRef: text(step.assigneeRef, tool, `${at}.assigneeRef`),
    };
  });

  for (const [index, step] of steps.entries()) {
    if (!goalIds.has(step.goalId)) {
      invalid(tool, `steps[${index}].goalId 引用了不存在的目标「${step.goalId}」`);
    }
    for (const need of step.needs) {
      if (!stepIds.has(need)) invalid(tool, `steps[${index}].needs 引用了不存在的步骤「${need}」`);
    }
  }
  return { goals, steps, ...(handoff ? { handoff } : {}) };
}

const INTENT_KEYS = {
  create: ["kind", "ref", "prefabId", "purpose"],
  wire: ["kind", "from", "outPort", "to", "inPort"],
  configure: ["kind", "ref", "inputBindings"],
} as const;

export function parseIntents(raw: unknown): G.Intent[] {
  const tool = "organizeScope";
  const value = record(raw, tool, "参数");
  fields(value, ["intents"], [], tool, "参数");
  const refs = new Set<string>();

  return list(value.intents, tool, "intents", 1).map((item, index) => {
    const at = `intents[${index}]`;
    const intent = record(item, tool, at);
    for (const key of Object.getOwnPropertyNames(intent)) {
      if (IDENTITY_FIELDS.has(key)) identityLeak(tool, key);
    }
    const kind = intent.kind;
    if (kind !== "create" && kind !== "wire" && kind !== "configure") {
      invalid(
        tool,
        `${at}.kind 只支持 create / wire / configure，收到「${String(kind)}」；不能提交 GraphOp 或身份字段`,
      );
    }
    fields(intent, INTENT_KEYS[kind], [], tool, at);

    if (kind === "create") {
      const ref = text(intent.ref, tool, `${at}.ref`);
      if (refs.has(ref)) invalid(tool, `${at}.ref 重复：「${ref}」；请为每个新节点使用唯一临时名`);
      refs.add(ref);
      return {
        kind,
        ref,
        prefabId: text(intent.prefabId, tool, `${at}.prefabId`),
        purpose: text(intent.purpose, tool, `${at}.purpose`),
      };
    }
    if (kind === "wire") {
      return {
        kind,
        from: text(intent.from, tool, `${at}.from`),
        outPort: text(intent.outPort, tool, `${at}.outPort`),
        to: text(intent.to, tool, `${at}.to`),
        inPort: text(intent.inPort, tool, `${at}.inPort`),
      };
    }
    const bindings = record(intent.inputBindings, tool, `${at}.inputBindings`);
    const inputBindings: Record<string, string> = {};
    for (const key of Object.getOwnPropertyNames(bindings)) {
      const cleanKey = key.trim();
      if (!cleanKey) invalid(tool, `${at}.inputBindings 不能包含空键`);
      const descriptor = Object.getOwnPropertyDescriptor(bindings, key);
      if (!descriptor || !("value" in descriptor)) {
        invalid(tool, `${at}.inputBindings.${key} 不能是访问器`);
      }
      inputBindings[cleanKey] = text(bindings[key], tool, `${at}.inputBindings.${key}`);
    }
    return { kind, ref: text(intent.ref, tool, `${at}.ref`), inputBindings };
  });
}

const LIMIT_KEYS = [
  "costMicros",
  "maxCostMicros",
  "maxNodes",
  "maxDepth",
  "parallelism",
  "maxAttempts",
  "maxIdleTurns",
] as const;

const LIMIT_MIN: Record<(typeof LIMIT_KEYS)[number], number> = {
  costMicros: 0,
  maxCostMicros: 0,
  maxNodes: 0,
  maxDepth: 1,
  parallelism: 1,
  maxAttempts: 1,
  maxIdleTurns: 1,
};

function parseLimits(raw: unknown, tool: string, path: string): Partial<G.Limits> & { maxCostMicros?: number } {
  const value = record(raw, tool, path);
  fields(value, [], LIMIT_KEYS, tool, path);
  const limits: Partial<G.Limits> & { maxCostMicros?: number } = {};
  for (const key of LIMIT_KEYS) {
    if (!Object.hasOwn(value, key) || isOmitted(value[key])) continue;
    limits[key] = integer(value[key], tool, `${path}.${key}`, LIMIT_MIN[key]);
  }
  return limits;
}

function parseCriteria(raw: unknown, tool: string, path: string): G.Order["criteria"] {
  const seen = new Set<string>();
  return list(raw, tool, path, 1).map((item, index) => {
    const at = `${path}[${index}]`;
    const criterion = record(item, tool, at);
    fields(criterion, ["id", "text"], [], tool, at);
    const id = text(criterion.id, tool, `${at}.id`);
    if (seen.has(id)) invalid(tool, `${at}.id 重复：「${id}」`);
    seen.add(id);
    return { id, text: text(criterion.text, tool, `${at}.text`) };
  });
}

export function parseIssueOrder(raw: unknown): IssueOrderArgs {
  const tool = "issueOrder";
  const value = record(raw, tool, "参数");
  fields(value, ["stepId", "objective", "criteria"], ["limits", "references"], tool, "参数");
  return {
    ...(!isOmitted(value.references) ? { references: parseTaskReferences(cleanTaskReferences(value.references)) } : {}),
    stepId: text(value.stepId, tool, "stepId"),
    objective: text(value.objective, tool, "objective"),
    criteria: parseCriteria(value.criteria, tool, "criteria"),
    limits: !isOmitted(value.limits) ? parseLimits(value.limits, tool, "limits") : undefined,
  };
}

export function parseEphemeralSpec(raw: unknown, tool = "runStep", path = "target.ephemeral"): G.EphemeralStepSpec {
  const value = record(raw, tool, path);
  fields(value, ["prefabId", "label"], ["model", "provider", "ownedPaths", "workerId"], tool, path);
  const prefabId = text(value.prefabId, tool, `${path}.prefabId`);
  const label = text(value.label, tool, `${path}.label`);
  const model = isOmitted(value.model) ? undefined : text(value.model, tool, `${path}.model`);
  const provider = isOmitted(value.provider) ? undefined : text(value.provider, tool, `${path}.provider`);
  if (provider && !model) invalid(tool, `${path} 指定 provider 时必须同时指定 model`);
  const workerId = isOmitted(value.workerId) ? undefined : text(value.workerId, tool, `${path}.workerId`);
  let ownedPaths: string[] | undefined;
  if (!isOmitted(value.ownedPaths)) {
    const rawPaths = list(value.ownedPaths, tool, `${path}.ownedPaths`, 0, 128);
    const seen = new Set<string>();
    ownedPaths = [];
    for (let i = 0; i < rawPaths.length; i += 1) {
      const entry = text(rawPaths[i], tool, `${path}.ownedPaths[${i}]`);
      if (!seen.has(entry)) {
        seen.add(entry);
        ownedPaths.push(entry);
      }
    }
  }
  return {
    prefabId,
    label,
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(ownedPaths !== undefined ? { ownedPaths } : {}),
    ...(workerId !== undefined ? { workerId } : {}),
  };
}

export function parseRunStep(raw: unknown): RunStepArgs {
  const tool = "runStep";
  const value = record(raw, tool, "参数");
  fields(value, ["stepId", "target"], [], tool, "参数");
  const target = record(value.target, tool, "target");
  fields(target, [], ["memberRef", "ephemeral", "mode", "temporary", "references", "guidance"], tool, "target");
  const mode = isOmitted(target.mode) ? "run_single_node" : target.mode;
  if (mode !== "run_to_node" && mode !== "run_single_node") {
    invalid(tool, "target.mode 只支持 run_to_node / run_single_node");
  }
  const ephemeral = isOmitted(target.ephemeral) ? undefined : parseEphemeralSpec(target.ephemeral, tool, "target.ephemeral");
  const memberRef = isOmitted(target.memberRef) ? undefined : text(target.memberRef, tool, "target.memberRef");
  if (!ephemeral && memberRef === undefined) {
    invalid(tool, "target 缺少必填字段「memberRef」（或提供 target.ephemeral 临时工人规格）");
  }
  return {
    stepId: text(value.stepId, tool, "stepId"),
    target: {
      mode,
      ...(memberRef !== undefined ? { memberRef } : {}),
      ...(ephemeral !== undefined ? { ephemeral } : {}),
      ...(!isOmitted(target.references) ? { references: parseTaskReferences(cleanTaskReferences(target.references)) } : {}),
      ...(isOmitted(target.temporary)
        ? {}
        : {
            temporary: parseWorkerTuning(
              cleanOptionalNullKeys(target.temporary, ["persona", "model", "provider", "thinkingLevel", "maxTokens"]),
            ),
          }),
      ...(isOmitted(target.guidance) ? {} : { guidance: text(target.guidance, tool, "target.guidance") }),
    },
  };
}

export function parseReport(raw: unknown): G.ReportInput {
  const tool = "report";
  const value = record(raw, tool, "参数");
  fields(
    value,
    ["summary"],
    ["final", "kind", "proofs", "threadId", "inReplyTo", "stepId", "references", "escalatedFrom"],
    tool,
    "参数",
  );
  let kind: G.ReportKind | undefined;
  let final: boolean;
  if (!isOmitted(value.kind)) {
    if (typeof value.kind !== "string" || !REPORT_KINDS.includes(value.kind as G.ReportKind)) {
      invalid(tool, `kind 只支持 ${REPORT_KINDS.join(" / ")}`);
    }
    kind = value.kind as G.ReportKind;
    final = kind === "final";
    if (!isOmitted(value.final) && boolean(value.final, tool, "final") !== final) {
      invalid(tool, `kind=${kind} 与 final=${String(value.final)} 冲突`);
    }
  } else {
    if (!Object.hasOwn(value, "final") || isOmitted(value.final)) {
      invalid(tool, "参数缺少必填字段「kind」或「final」");
    }
    final = boolean(value.final, tool, "final");
    kind = final ? "final" : "progress";
  }
  const summary = text(value.summary, tool, "summary");
  const rawProofs = isOmitted(value.proofs) ? [] : list(value.proofs, tool, "proofs", 0);
  const proofs = rawProofs.map((item, index) => {
    const at = `proofs[${index}]`;
    const proof = record(item, tool, at);
    fields(proof, ["criterionId", "ref"], [], tool, at);
    return {
      criterionId: text(proof.criterionId, tool, `${at}.criterionId`),
      ref: text(proof.ref, tool, `${at}.ref`),
    };
  });
  return {
    final,
    kind,
    summary,
    proofs,
    ...(!isOmitted(value.threadId) ? { threadId: text(value.threadId, tool, "threadId") } : {}),
    ...(!isOmitted(value.inReplyTo) ? { inReplyTo: text(value.inReplyTo, tool, "inReplyTo") } : {}),
    ...(!isOmitted(value.stepId) ? { stepId: text(value.stepId, tool, "stepId") } : {}),
    ...(!isOmitted(value.references) ? { references: parseTaskReferences(cleanTaskReferences(value.references)) } : {}),
    ...(!isOmitted(value.escalatedFrom)
      ? {
          escalatedFrom: parseEscalationLink(
            cleanOptionalNullKeys(value.escalatedFrom, ["threadId", "reportId", "requestId"]),
          ),
        }
      : {}),
  };
}

const DECISION_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "reason",
  "criterionIds",
  "references",
  "nextGuidance",
  "escalate",
]);

function parseDecision(raw: unknown, tool: string, path: string): G.Decision {
  const value = record(raw, tool, path);
  for (const key of Object.getOwnPropertyNames(value)) {
    if (IDENTITY_FIELDS.has(key)) identityLeak(tool, key);
  }
  const kind = value.kind;
  if (kind === "accept") {
    const cleaned = stripFlattenedNullSiblings(value, DECISION_SCHEMA_KEYS, ["kind"], tool, path);
    fields(cleaned, ["kind"], ["reason", "references"], tool, path);
    return {
      kind: "accept",
      ...(!isOmitted(cleaned.reason) ? { reason: text(cleaned.reason, tool, `${path}.reason`) } : {}),
      ...(!isOmitted(cleaned.references) ? { references: parseTaskReferences(cleanTaskReferences(cleaned.references)) } : {}),
    };
  }
  if (kind === "supplement" || kind === "rework") {
    const cleaned = stripFlattenedNullSiblings(value, DECISION_SCHEMA_KEYS, ["kind", "reason", "criterionIds"], tool, path);
    fields(cleaned, ["kind", "reason", "criterionIds"], ["references"], tool, path);
    return {
      kind,
      reason: text(cleaned.reason, tool, `${path}.reason`),
      criterionIds: textList(cleaned.criterionIds, tool, `${path}.criterionIds`, 1),
      ...(!isOmitted(cleaned.references) ? { references: parseTaskReferences(cleanTaskReferences(cleaned.references)) } : {}),
    };
  }
  if (typeof kind === "string" && NON_FINAL_DECISION_KINDS.includes(kind as G.NonFinalDecisionKind)) {
    const optional = ["references", "nextGuidance", ...(kind === "hold_escalated" ? ["escalate"] : [])];
    const cleaned = stripFlattenedNullSiblings(value, DECISION_SCHEMA_KEYS, ["kind", "reason"], tool, path);
    fields(cleaned, ["kind", "reason"], optional, tool, path);
    let escalate: { kind?: "proposal" | "help"; summary: string; references?: G.TaskReference[] } | undefined;
    if (kind === "hold_escalated" && !isOmitted(cleaned.escalate)) {
      const esc = record(cleaned.escalate, tool, `${path}.escalate`);
      fields(esc, ["summary"], ["kind", "references"], tool, `${path}.escalate`);
      const escKind = isOmitted(esc.kind) ? undefined
        : esc.kind === "proposal" || esc.kind === "help" ? esc.kind
        : invalid(tool, `${path}.escalate.kind 只支持 proposal / help`);
      escalate = {
        ...(escKind ? { kind: escKind } : {}),
        summary: text(esc.summary, tool, `${path}.escalate.summary`),
        ...(!isOmitted(esc.references) ? { references: parseTaskReferences(cleanTaskReferences(esc.references)) } : {}),
      };
    }
    return {
      kind: kind as G.NonFinalDecisionKind,
      reason: text(cleaned.reason, tool, `${path}.reason`),
      ...(!isOmitted(cleaned.references) ? { references: parseTaskReferences(cleanTaskReferences(cleaned.references)) } : {}),
      ...(!isOmitted(cleaned.nextGuidance) ? { nextGuidance: text(cleaned.nextGuidance, tool, `${path}.nextGuidance`) } : {}),
      ...(escalate ? { escalate } : {}),
    };
  }
  invalid(tool, `${path}.kind 只支持 accept / supplement / rework / ${NON_FINAL_DECISION_KINDS.join(" / ")}`);
}

function parseReviewTarget(
  raw: unknown,
  tool: string,
  path: string,
  live?: LiveValidationContext,
): G.ReviewTarget {
  const value = record(raw, tool, path);
  fields(value, ["orderId", "reportId"], ["attempt", "reportSeq", "expectedRevision"], tool, path);
  const orderId = text(value.orderId, tool, `${path}.orderId`);
  const reportId = text(value.reportId, tool, `${path}.reportId`);
  const liveChild = live?.children?.find((child) => child.id === orderId);
  const liveReport = live?.reports?.find((rep) => rep.id === reportId && rep.orderId === orderId);

  let attempt: number;
  if (!isOmitted(value.attempt)) {
    attempt = integer(value.attempt, tool, `${path}.attempt`, 1);
    if (liveChild && attempt !== liveChild.attempt) {
      invalid(tool, `${path}.attempt=${attempt} 与当前子任务 attempt=${liveChild.attempt} 不一致`);
    }
  } else if (liveChild) {
    attempt = liveChild.attempt;
  } else {
    invalid(tool, `${path} 缺少必填字段「attempt」`);
  }

  let reportSeq: number;
  if (!isOmitted(value.reportSeq)) {
    reportSeq = integer(value.reportSeq, tool, `${path}.reportSeq`, 1);
    if (liveReport && reportSeq !== liveReport.seq) {
      invalid(tool, `${path}.reportSeq=${reportSeq} 与当前报告 seq=${liveReport.seq} 不一致`);
    }
  } else if (liveReport) {
    reportSeq = liveReport.seq;
  } else {
    invalid(tool, `${path} 缺少必填字段「reportSeq」`);
  }

  let expectedRevision: number;
  if (!isOmitted(value.expectedRevision)) {
    expectedRevision = integer(value.expectedRevision, tool, `${path}.expectedRevision`, 0);
    if (liveChild && expectedRevision !== liveChild.revision) {
      invalid(tool, `${path}.expectedRevision=${expectedRevision} 与当前子任务 revision=${liveChild.revision} 不一致`);
    }
  } else if (liveChild) {
    expectedRevision = liveChild.revision;
  } else {
    invalid(tool, `${path} 缺少必填字段「expectedRevision」`);
  }

  return { orderId, attempt, reportId, reportSeq, expectedRevision };
}

export function parseReview(raw: unknown, live?: LiveValidationContext): ReviewArgs {
  const tool = "review";
  const value = record(raw, tool, "参数");
  // 统一形态：同时支持 { target, decision } 与扁平 { orderId, reportId, decision }（宿主有实时子单时自动补齐）。
  if (isOmitted(value.target) && !isOmitted(value.orderId) && !isOmitted(value.reportId) && live?.children?.length) {
    const cleaned: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === "target" && isOmitted(value[key])) continue;
      cleaned[key] = value[key];
    }
    fields(cleaned, ["orderId", "reportId", "decision"], [], tool, "参数");
    return {
      target: parseReviewTarget({ orderId: cleaned.orderId, reportId: cleaned.reportId }, tool, "target", live),
      decision: parseDecision(cleaned.decision, tool, "decision"),
    };
  }
  // 扁平 schema 下若模型对未用键填 null 且已提供合法 target，归范为省略；非 null 的顶层 orderId 仍严禁（身份泄露）。
  const cleaned: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(value)) {
    if ((key === "orderId" || key === "reportId") && isOmitted(value[key]) && !isOmitted(value.target)) {
      continue;
    }
    cleaned[key] = value[key];
  }
  fields(cleaned, ["target", "decision"], [], tool, "参数");
  return {
    target: parseReviewTarget(cleaned.target, tool, "target", live),
    decision: parseDecision(cleaned.decision, tool, "decision"),
  };
}

export function parseReviewStep(raw: unknown): ReviewStepArgs {
  const tool = "reviewStep";
  const value = record(raw, tool, "参数");
  fields(value, ["stepId", "runId", "decision"], [], tool, "参数");
  return {
    stepId: text(value.stepId, tool, "stepId"),
    runId: text(value.runId, tool, "runId"),
    decision: parseDecision(value.decision, tool, "decision"),
  };
}

const REQUEST_SUPPORT_SCHEMA_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "reason",
  "stepId",
  "additionalMicros",
  "question",
  "references",
  "threadId",
  "escalatedFrom",
  "options",
  "recommendation",
  "requestedPrefabIds",
]);

export function parseRequestSupport(raw: unknown): G.RequestInput {
  const tool = "requestSupport";
  const value = record(raw, tool, "参数");
  for (const key of Object.getOwnPropertyNames(value)) {
    if (IDENTITY_FIELDS.has(key) && !(key === "threadId" && value.kind === "support")) {
      identityLeak(tool, key);
    }
  }
  const kind = value.kind;
  if (typeof kind !== "string") invalid(tool, "参数缺少必填字段「kind」");
  if (kind === "graph") {
    invalid(tool, "图申请不能由模型直接提交；请在 organizeScope 中提交受限意图，由宿主生成预演申请");
  }
  if (kind === "retire" || kind === "share" || kind === "experience") {
    invalid(tool, `当前阶段不支持「${kind}」申请；只接受 budget / support / permission`);
  }
  if (kind !== "budget" && kind !== "support" && kind !== "permission") {
    invalid(tool, `不支持的申请类型「${kind}」；只接受 budget / support / permission`);
  }
  const dependent =
    kind === "budget" ? "additionalMicros" : kind === "support" ? "question" : "requestedPrefabIds";
  const optional = kind === "support"
    ? ["stepId", "references", "threadId", "escalatedFrom", "options", "recommendation"]
    : ["stepId"];
  const cleaned = stripFlattenedNullSiblings(value, REQUEST_SUPPORT_SCHEMA_KEYS, ["kind", "reason", dependent], tool, "参数");
  fields(cleaned, ["kind", "reason", dependent], optional, tool, "参数");
  const reason = text(cleaned.reason, tool, "reason");
  const step = !isOmitted(cleaned.stepId) ? { stepId: text(cleaned.stepId, tool, "stepId") } : {};
  if (kind === "budget") {
    return { kind, reason, ...step, additionalMicros: integer(cleaned.additionalMicros, tool, "additionalMicros", 1) };
  }
  if (kind === "support") {
    return {
      kind,
      reason,
      ...step,
      question: text(cleaned.question, tool, "question"),
      ...(!isOmitted(cleaned.references) ? { references: parseTaskReferences(cleanTaskReferences(cleaned.references)) } : {}),
      ...(!isOmitted(cleaned.threadId) ? { threadId: text(cleaned.threadId, tool, "threadId") } : {}),
      ...(!isOmitted(cleaned.escalatedFrom)
        ? {
            escalatedFrom: parseEscalationLink(
              cleanOptionalNullKeys(cleaned.escalatedFrom, ["threadId", "reportId", "requestId"]),
            ),
          }
        : {}),
      ...(!isOmitted(cleaned.options) ? { options: textList(cleaned.options, tool, "options", 1, 12) } : {}),
      ...(!isOmitted(cleaned.recommendation) ? { recommendation: text(cleaned.recommendation, tool, "recommendation") } : {}),
    };
  }
  return { kind, reason, ...step, requestedPrefabIds: textList(cleaned.requestedPrefabIds, tool, "requestedPrefabIds", 1) };
}

export function parseResolveRequest(raw: unknown, live?: LiveValidationContext): G.Resolution {
  const tool = "resolveRequest";
  const value = record(raw, tool, "参数");
  fields(
    value,
    ["requestId", "outcome", "reason"],
    ["expectedRequestRevision", "digest", "references", "nextGuidance"],
    tool,
    "参数",
  );
  const outcome = value.outcome;
  if (outcome !== "approve" && outcome !== "reject" && outcome !== "answer") {
    invalid(tool, "outcome 只支持 approve / reject / answer");
  }
  const requestId = text(value.requestId, tool, "requestId");
  const liveRecord = live?.requests?.find((item) => item.id === requestId);

  let expectedRequestRevision: number;
  if (!isOmitted(value.expectedRequestRevision)) {
    expectedRequestRevision = integer(value.expectedRequestRevision, tool, "expectedRequestRevision", 1);
    if (liveRecord && expectedRequestRevision !== liveRecord.revision) {
      invalid(tool, `expectedRequestRevision=${expectedRequestRevision} 与当前申请 revision=${liveRecord.revision} 不一致`);
    }
  } else if (liveRecord) {
    expectedRequestRevision = liveRecord.revision;
  } else {
    invalid(tool, "参数缺少必填字段「expectedRequestRevision」");
  }

  let digest: string;
  if (!isOmitted(value.digest)) {
    digest = text(value.digest, tool, "digest");
    if (liveRecord && digest !== liveRecord.digest) {
      invalid(tool, "digest 与当前申请摘要不一致，请刷新 inspectScope 后重试");
    }
  } else if (liveRecord) {
    digest = liveRecord.digest;
  } else {
    invalid(tool, "参数缺少必填字段「digest」");
  }

  return {
    requestId,
    expectedRequestRevision,
    digest,
    outcome,
    reason: text(value.reason, tool, "reason", true),
    ...(!isOmitted(value.references) ? { references: parseTaskReferences(cleanTaskReferences(value.references)) } : {}),
    ...(!isOmitted(value.nextGuidance) ? { nextGuidance: text(value.nextGuidance, tool, "nextGuidance") } : {}),
  };
}
