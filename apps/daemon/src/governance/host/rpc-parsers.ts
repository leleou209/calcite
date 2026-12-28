/**
 * Pure Governance RPC parameter validators, error mapping, and ActionView projection
 * extracted from `governance-rpc.ts` to keep every file cohesive and <= 800 lines.
 */
import {
  assertSafeId,
  canonicalJson,
  NON_FINAL_DECISION_KINDS,
  parseEscalationLink,
  parseTaskReferences,
  sha256Hex,
  type Governance as G,
} from "@calcite/contract";
import { RpcNotConfiguredError } from "@calcite/rpc";
import {
  MAX_BOARD_BODY_CHARS,
  validateBoardPostInput,
  type BoardAttachment,
  type BoardMessageKind,
} from "../board.ts";
import type { ModelCallUsage } from "../budget.ts";
import { normalizeLimits } from "../order.ts";
import type { Projection } from "../store.ts";

export type GovernanceErrorCode =
  | "FORBIDDEN"
  | "RESOURCE_NOT_FOUND"
  | "VERSION_CONFLICT"
  | "UNPROCESSABLE_ENTITY";

export class GovernanceRpcError extends Error {
  readonly code: GovernanceErrorCode;

  constructor(code: GovernanceErrorCode, message: string) {
    super(message);
    this.name = "GovernanceRpcError";
    this.code = code;
  }
}

export function unprocessable(message: string): GovernanceRpcError {
  return new GovernanceRpcError("UNPROCESSABLE_ENTITY", message);
}

export function conflict(message: string): GovernanceRpcError {
  return new GovernanceRpcError("VERSION_CONFLICT", message);
}

export function notFound(message: string): GovernanceRpcError {
  return new GovernanceRpcError("RESOURCE_NOT_FOUND", message);
}

export function forbidden(message: string): GovernanceRpcError {
  return new GovernanceRpcError("FORBIDDEN", message);
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 宿主普通 Error → 协议错误。 */
export function translateHostError(err: unknown): unknown {
  if (err instanceof GovernanceRpcError || err instanceof RpcNotConfiguredError) return err;
  const message = messageOf(err);
  if (/修订冲突|任务已变化|请刷新后再|已结束|已暂停|未处于暂停状态|报告已失效|报告已变化|申请已决定|申请版本已变化|申请摘要不一致|不能重复决定|重复提交|请求内容不一致/.test(message)) {
    return conflict(message);
  }
  if (/无权|不能批准或否决|超出可授予范围|超出当前授权范围|只有用户|只有求助|不能决定|不能批准/.test(message)) {
    return forbidden(message);
  }
  if (/不存在|找不到/.test(message)) return notFound(message);
  return unprocessable(message);
}

export function host<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw translateHostError(err);
  }
}

export type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectOf(value: unknown, what: string): Rec {
  if (!isRecord(value)) throw unprocessable(`${what} 必须是对象`);
  return value;
}

function textOf(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim()) throw unprocessable(`${what} 不能为空`);
  return value;
}

function intOf(value: unknown, what: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw unprocessable(`${what} 必须是大于等于 ${minimum} 的整数`);
  }
  return value;
}

function boolOf(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw unprocessable(`${what} 必须是布尔值`);
  return value;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], what: string): T {
  if (typeof value !== "string" || !options.includes(value as T)) {
    throw unprocessable(`${what} 只能是 ${options.join(" / ")}`);
  }
  return value as T;
}

function exactKeys(obj: Rec, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw unprocessable(`${what} 包含未支持的字段：${key}`);
  }
}

function safeId(value: unknown, what: string): string {
  const id = textOf(value, what);
  try {
    assertSafeId(id, what);
  } catch (err) {
    throw unprocessable(messageOf(err));
  }
  return id;
}

/** 身份只能来自 RPC 会话；请求体一旦出现这些键直接 403。 */
const IDENTITY_KEYS = ["actor", "from", "sender", "sessionRef", "userId", "user", "identity", "issuer", "endpoint"] as const;

export function identityGuard(raw: Rec): void {
  for (const key of IDENTITY_KEYS) {
    if (Object.hasOwn(raw, key)) throw forbidden(`身份只能由 RPC 会话派生，不能自报 ${key}`);
  }
}

export function paramsOf(raw: unknown): Rec {
  const params = objectOf(raw, "params");
  identityGuard(params);
  return params;
}

const DOMAIN_KEYS = ["rootGraphId", "branchId"] as const;
const MUTATION_KEYS = [...DOMAIN_KEYS, "orderId", "expectedRevision", "idempotencyKey"] as const;

export function domainOf(p: Rec): G.Domain {
  return { rootGraphId: safeId(p.rootGraphId, "rootGraphId"), branchId: safeId(p.branchId, "branchId") };
}

function mutationOf(p: Rec): G.Mutation {
  return {
    ...domainOf(p),
    orderId: safeId(p.orderId, "orderId"),
    expectedRevision: intOf(p.expectedRevision, "expectedRevision", 1),
    idempotencyKey: textOf(p.idempotencyKey, "idempotencyKey"),
  };
}

function parseCriteria(value: unknown): G.Order["criteria"] {
  if (!Array.isArray(value) || value.length === 0) throw unprocessable("criteria 至少要有一项");
  const seen = new Set<string>();
  return value.map((item, index) => {
    const entry = objectOf(item, `criteria[${index}]`);
    exactKeys(entry, ["id", "text"], `criteria[${index}]`);
    const id = textOf(entry.id, `criteria[${index}].id`);
    if (seen.has(id)) throw unprocessable(`验收标准编号重复：${id}`);
    seen.add(id);
    return { id, text: textOf(entry.text, `criteria[${index}].text`) };
  });
}

const LIMIT_KEYS = ["costMicros", "maxCostMicros", "maxNodes", "maxDepth", "parallelism", "maxAttempts", "maxIdleTurns"] as const;

function parseLimits(value: unknown): G.Limits & { maxCostMicros?: number } {
  if (value === undefined) return normalizeLimits();
  const limits = objectOf(value, "limits");
  exactKeys(limits, LIMIT_KEYS, "limits");
  const partial: Partial<G.Limits> & { maxCostMicros?: number } = {};
  for (const key of LIMIT_KEYS) {
    if (limits[key] !== undefined) partial[key] = intOf(limits[key], `limits.${key}`, 0);
  }
  if (partial.maxDepth !== undefined && partial.maxDepth < 1) throw unprocessable("limits.maxDepth 必须大于等于 1");
  if (partial.parallelism !== undefined && partial.parallelism < 1) throw unprocessable("limits.parallelism 必须大于等于 1");
  if (partial.maxAttempts !== undefined && partial.maxAttempts < 1) throw unprocessable("limits.maxAttempts 必须大于等于 1");
  if (partial.maxIdleTurns !== undefined && partial.maxIdleTurns < 1) throw unprocessable("limits.maxIdleTurns 必须大于等于 1");
  const normalized = normalizeLimits(partial) as G.Limits & { maxCostMicros?: number };
  if (partial.maxCostMicros !== undefined && partial.maxCostMicros > 0) {
    normalized.maxCostMicros = partial.maxCostMicros;
  } else {
    delete normalized.maxCostMicros;
  }
  return normalized;
}

const POLICY_KEYS = ["allowedPrefabIds", "allowCreation", "allowDelegation", "humanFinalReview"] as const;

function parsePolicy(value: unknown): Omit<G.Policy, "revision"> {
  const policy = objectOf(value, "policy");
  exactKeys(policy, POLICY_KEYS, "policy");
  const ids = policy.allowedPrefabIds;
  if (!Array.isArray(ids) || ids.length === 0) throw unprocessable("policy.allowedPrefabIds 至少要有一项");
  const allowed: string[] = [];
  for (const [index, id] of ids.entries()) {
    const prefabId = textOf(id, `policy.allowedPrefabIds[${index}]`);
    if (allowed.includes(prefabId)) throw unprocessable(`policy.allowedPrefabIds 包含重复项：${prefabId}`);
    allowed.push(prefabId);
  }
  return {
    allowedPrefabIds: allowed,
    allowCreation: boolOf(policy.allowCreation, "policy.allowCreation"),
    allowDelegation: boolOf(policy.allowDelegation, "policy.allowDelegation"),
    humanFinalReview: boolOf(policy.humanFinalReview, "policy.humanFinalReview"),
  };
}

function parseOptionalRefs(value: unknown): G.TaskReference[] | undefined {
  if (value === undefined) return undefined;
  try {
    return parseTaskReferences(value);
  } catch (err) {
    throw unprocessable(messageOf(err));
  }
}

function parseDecision(value: unknown): G.Decision {
  const decision = objectOf(value, "decision");
  const allKinds = ["accept", "supplement", "rework", ...NON_FINAL_DECISION_KINDS] as const;
  const kind = oneOf(decision.kind, allKinds, "decision.kind");
  if (kind === "accept") {
    exactKeys(decision, ["kind", "reason", "references"], "decision");
    const reason = decision.reason === undefined ? undefined : textOf(decision.reason, "decision.reason");
    const references = parseOptionalRefs(decision.references);
    return { kind, ...(reason ? { reason } : {}), ...(references?.length ? { references } : {}) };
  }
  if (kind === "supplement" || kind === "rework") {
    exactKeys(decision, ["kind", "reason", "criterionIds", "references"], "decision");
    const criteria = decision.criterionIds;
    if (!Array.isArray(criteria) || criteria.length === 0) throw unprocessable("退回或补证必须指出验收标准");
    const references = parseOptionalRefs(decision.references);
    return {
      kind,
      reason: textOf(decision.reason, "decision.reason"),
      criterionIds: criteria.map((id, index) => textOf(id, `decision.criterionIds[${index}]`)),
      ...(references?.length ? { references } : {}),
    };
  }
  exactKeys(decision, ["kind", "reason", "references", "nextGuidance"], "decision");
  const references = parseOptionalRefs(decision.references);
  const nextGuidance = decision.nextGuidance === undefined ? undefined : textOf(decision.nextGuidance, "decision.nextGuidance");
  return {
    kind,
    reason: textOf(decision.reason, "decision.reason"),
    ...(references?.length ? { references } : {}),
    ...(nextGuidance ? { nextGuidance } : {}),
  };
}

const RESOLUTION_KEYS = ["requestId", "expectedRequestRevision", "digest", "outcome", "reason", "references", "nextGuidance"] as const;

function parseResolution(value: unknown): G.Resolution {
  const resolution = objectOf(value, "resolution");
  exactKeys(resolution, RESOLUTION_KEYS, "resolution");
  const outcome = oneOf(resolution.outcome, ["approve", "reject", "answer"] as const, "resolution.outcome");
  if (typeof resolution.reason !== "string") throw unprocessable("resolution.reason 必须是字符串");
  if ((outcome === "reject" || outcome === "answer") && !resolution.reason.trim()) {
    throw unprocessable("否决或回答必须填写原因");
  }
  const references = parseOptionalRefs(resolution.references);
  const nextGuidance = resolution.nextGuidance === undefined ? undefined : textOf(resolution.nextGuidance, "resolution.nextGuidance");
  return {
    requestId: textOf(resolution.requestId, "resolution.requestId"),
    expectedRequestRevision: intOf(resolution.expectedRequestRevision, "resolution.expectedRequestRevision", 1),
    digest: textOf(resolution.digest, "resolution.digest"),
    outcome,
    reason: resolution.reason,
    ...(references?.length ? { references } : {}),
    ...(nextGuidance ? { nextGuidance } : {}),
  };
}

const USER_REQUEST_KINDS = ["budget", "support", "permission"] as const;

function parseRequestInput(value: unknown): G.RequestInput {
  const input = objectOf(value, "input");
  const rawKind = textOf(input.kind, "input.kind");
  if (rawKind === "graph") throw unprocessable("图申请只能引用预演服务生成的 previewRef，不能由用户 RPC 提交");
  if (rawKind === "retire" || rawKind === "share" || rawKind === "experience") {
    throw unprocessable("当前阶段不支持该申请类型");
  }
  const kind = oneOf(rawKind, USER_REQUEST_KINDS, "input.kind");
  const reason = textOf(input.reason, "input.reason");
  const stepId = input.stepId === undefined ? undefined : textOf(input.stepId, "input.stepId");
  if (kind === "budget") {
    exactKeys(input, ["kind", "reason", "stepId", "additionalMicros"], "input");
    return {
      kind,
      reason,
      ...(stepId === undefined ? {} : { stepId }),
      additionalMicros: intOf(input.additionalMicros, "input.additionalMicros", 1),
    };
  }
  if (kind === "support") {
    exactKeys(input, ["kind", "reason", "stepId", "question", "references", "threadId", "escalatedFrom", "options", "recommendation"], "input");
    const references = parseOptionalRefs(input.references);
    const threadId = input.threadId === undefined ? undefined : textOf(input.threadId, "input.threadId");
    let escalatedFrom: G.EscalationLink | undefined;
    if (input.escalatedFrom !== undefined) {
      try { escalatedFrom = parseEscalationLink(input.escalatedFrom); }
      catch (err) { throw unprocessable(messageOf(err)); }
    }
    let options: string[] | undefined;
    if (input.options !== undefined) {
      if (!Array.isArray(input.options) || !input.options.length) throw unprocessable("备选方案列表不能为空");
      options = input.options.map((opt, idx) => textOf(opt, `input.options[${idx}]`));
    }
    const recommendation = input.recommendation === undefined ? undefined : textOf(input.recommendation, "input.recommendation");
    return {
      kind,
      reason,
      ...(stepId === undefined ? {} : { stepId }),
      question: textOf(input.question, "input.question"),
      ...(references?.length ? { references } : {}),
      ...(threadId ? { threadId } : {}),
      ...(escalatedFrom ? { escalatedFrom } : {}),
      ...(options ? { options } : {}),
      ...(recommendation ? { recommendation } : {}),
    };
  }
  exactKeys(input, ["kind", "reason", "stepId", "requestedPrefabIds"], "input");
  const ids = input.requestedPrefabIds;
  if (!Array.isArray(ids) || ids.length === 0) throw unprocessable("权限申请至少需要一个预制件");
  const requestedPrefabIds: string[] = [];
  for (const [index, id] of ids.entries()) {
    const prefabId = textOf(id, `input.requestedPrefabIds[${index}]`);
    if (requestedPrefabIds.includes(prefabId)) throw unprocessable(`权限申请包含重复预制件：${prefabId}`);
    requestedPrefabIds.push(prefabId);
  }
  return { kind, reason, ...(stepId === undefined ? {} : { stepId }), requestedPrefabIds };
}

export type ParsedStartInput = Parameters<G.GovernanceRpc["governance.start"]>[0] & {
  allowConcurrent?: boolean;
};

export function parseStart(raw: Rec): ParsedStartInput {
  exactKeys(
    raw,
    [...DOMAIN_KEYS, "threadId", "objective", "criteria", "limits", "deadlineMs", "mode", "policy", "idempotencyKey", "allowConcurrent"],
    "governance.start",
  );
  const deadlineMs = raw.deadlineMs === undefined ? undefined : intOf(raw.deadlineMs, "deadlineMs", 1);
  const allowConcurrent = raw.allowConcurrent === undefined ? undefined : boolOf(raw.allowConcurrent, "allowConcurrent");
  return {
    ...domainOf(raw),
    threadId: textOf(raw.threadId, "threadId"),
    objective: textOf(raw.objective, "objective"),
    criteria: parseCriteria(raw.criteria),
    limits: parseLimits(raw.limits),
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    mode: oneOf(raw.mode, ["proposal", "bounded"] as const, "mode"),
    policy: parsePolicy(raw.policy),
    idempotencyKey: textOf(raw.idempotencyKey, "idempotencyKey"),
    ...(allowConcurrent !== undefined ? { allowConcurrent } : {}),
  };
}

export function parseView(raw: Rec): {
  domain: G.Domain;
  options: { orderId?: string; cursor?: string; limit?: number };
  previewRef?: string;
} {
  exactKeys(raw, [...DOMAIN_KEYS, "orderId", "cursor", "limit", "previewRef"], "governance.view");
  const options: { orderId?: string; cursor?: string; limit?: number } = {};
  if (raw.orderId !== undefined) options.orderId = safeId(raw.orderId, "orderId");
  if (raw.cursor !== undefined) options.cursor = textOf(raw.cursor, "cursor");
  if (raw.limit !== undefined) options.limit = intOf(raw.limit, "limit", 1);
  if (options.limit !== undefined && options.limit > 200) throw unprocessable("limit 不能超过 200");
  return {
    domain: domainOf(raw),
    options,
    ...(raw.previewRef === undefined ? {} : { previewRef: textOf(raw.previewRef, "previewRef") }),
  };
}

export function parseControl(raw: Rec): G.Mutation & G.GovernanceControlAction {
  const action = oneOf(raw.action, ["pause", "resume", "stop", "takeover", "setDeadline"] as const, "action");
  if (action === "setDeadline") {
    exactKeys(
      raw,
      [...MUTATION_KEYS, "action", "reason", "deadlineMs", "resumeAfterChange", "includeLegacyChildren"],
      "governance.control",
    );
    if (!Object.hasOwn(raw, "deadlineMs")) throw unprocessable("setDeadline 必须显式提供 deadlineMs（正整数毫秒或 null）");
    const deadlineMs = raw.deadlineMs === null ? null : intOf(raw.deadlineMs, "deadlineMs", 1);
    if (typeof raw.resumeAfterChange !== "boolean") throw unprocessable("setDeadline 必须显式提供布尔字段 resumeAfterChange");
    if (raw.includeLegacyChildren !== undefined && typeof raw.includeLegacyChildren !== "boolean") {
      throw unprocessable("includeLegacyChildren 必须是布尔值");
    }
    return {
      ...mutationOf(raw),
      action,
      deadlineMs,
      resumeAfterChange: raw.resumeAfterChange,
      ...(raw.includeLegacyChildren !== undefined ? { includeLegacyChildren: raw.includeLegacyChildren } : {}),
      reason: textOf(raw.reason, "reason"),
    };
  }
  exactKeys(raw, [...MUTATION_KEYS, "action", "reason"], "governance.control");
  return { ...mutationOf(raw), action, reason: textOf(raw.reason, "reason") };
}

export function parseReview(raw: Rec): G.Mutation & { attempt: number; reportId: string; reportSeq: number; decision: G.Decision } {
  exactKeys(raw, [...MUTATION_KEYS, "attempt", "reportId", "reportSeq", "decision"], "governance.review");
  return {
    ...mutationOf(raw),
    attempt: intOf(raw.attempt, "attempt", 1),
    reportId: textOf(raw.reportId, "reportId"),
    reportSeq: intOf(raw.reportSeq, "reportSeq", 1),
    decision: parseDecision(raw.decision),
  };
}

export function parseRequest(raw: Rec): G.Mutation & { input: G.RequestInput } {
  exactKeys(raw, [...MUTATION_KEYS, "input"], "governance.request");
  return { ...mutationOf(raw), input: parseRequestInput(raw.input) };
}

export function parseResolve(raw: Rec): G.Mutation & { resolution: G.Resolution } {
  exactKeys(raw, [...MUTATION_KEYS, "resolution"], "governance.resolve");
  return { ...mutationOf(raw), resolution: parseResolution(raw.resolution) };
}

export function parsePolicyMutation(raw: Rec): G.Mutation & {
  expectedPolicyRevision: number;
  policy: Omit<G.Policy, "revision">;
} {
  exactKeys(raw, [...MUTATION_KEYS, "expectedPolicyRevision", "policy"], "governance.policy");
  return {
    ...mutationOf(raw),
    expectedPolicyRevision: intOf(raw.expectedPolicyRevision, "expectedPolicyRevision", 0),
    policy: parsePolicy(raw.policy),
  };
}

export function parseAction(raw: Rec): G.Domain & { idempotencyKey: string } {
  exactKeys(raw, [...DOMAIN_KEYS, "idempotencyKey"], "governance.action");
  return { ...domainOf(raw), idempotencyKey: textOf(raw.idempotencyKey, "idempotencyKey") };
}

function parseModelCallUsage(value: unknown): ModelCallUsage {
  const obj = objectOf(value, "usage");
  exactKeys(obj, ["inputTokens", "outputTokens", "cacheReadTokens", "estimatedUsd", "model"], "usage");
  const out: ModelCallUsage = {};
  if (obj.inputTokens !== undefined) out.inputTokens = intOf(obj.inputTokens, "usage.inputTokens", 0);
  if (obj.outputTokens !== undefined) out.outputTokens = intOf(obj.outputTokens, "usage.outputTokens", 0);
  if (obj.cacheReadTokens !== undefined) out.cacheReadTokens = intOf(obj.cacheReadTokens, "usage.cacheReadTokens", 0);
  if (obj.estimatedUsd !== undefined) {
    if (typeof obj.estimatedUsd !== "number" || !Number.isFinite(obj.estimatedUsd) || obj.estimatedUsd < 0) {
      throw unprocessable("usage.estimatedUsd 必须是非负有限数");
    }
    out.estimatedUsd = obj.estimatedUsd;
  }
  if (obj.model !== undefined) out.model = textOf(obj.model, "usage.model");
  if (Object.keys(out).length === 0) throw unprocessable("usage 至少包含一项用量字段");
  return out;
}

export function parseReconcileModelCall(raw: Rec): G.Domain & {
  callId: string;
  resolution?: "settle" | "release";
  actualMicros?: number;
  usage?: ModelCallUsage;
  reason?: string;
} {
  exactKeys(
    raw,
    [...DOMAIN_KEYS, "callId", "resolution", "actualCostMicros", "actualMicros", "usage", "note", "reason"],
    "governance.reconcile_model_call",
  );
  const callId = textOf(raw.callId, "callId");
  const resolution = raw.resolution === undefined ? undefined : oneOf(raw.resolution, ["settle", "release"] as const, "resolution");
  const actualCost = raw.actualCostMicros === undefined ? undefined : intOf(raw.actualCostMicros, "actualCostMicros", 0);
  const actualAlias = raw.actualMicros === undefined ? undefined : intOf(raw.actualMicros, "actualMicros", 0);
  if (actualCost !== undefined && actualAlias !== undefined && actualCost !== actualAlias) {
    throw unprocessable("actualCostMicros 与 actualMicros 数值不一致");
  }
  const actualMicros = actualCost ?? actualAlias;
  const usage = raw.usage === undefined ? undefined : parseModelCallUsage(raw.usage);
  const note = raw.note === undefined ? undefined : textOf(raw.note, "note");
  const reasonRaw = raw.reason === undefined ? undefined : textOf(raw.reason, "reason");
  const reason = note ?? reasonRaw;
  if (resolution !== "release" && actualMicros === undefined && usage === undefined) {
    throw unprocessable("核对结算模型调用必须提供 actualCostMicros（或 actualMicros）或 usage，或传 resolution: \"release\"");
  }
  if (resolution === "release" && (actualMicros !== undefined || usage !== undefined)) {
    throw unprocessable("resolution: \"release\" 不能同时提供 actualCostMicros 或 usage");
  }
  return {
    ...domainOf(raw),
    callId,
    ...(resolution !== undefined ? { resolution } : {}),
    ...(actualMicros !== undefined ? { actualMicros } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function parseTimeline(raw: Rec): G.Domain & { orderId?: string; limit?: number } {
  exactKeys(raw, [...DOMAIN_KEYS, "orderId", "limit"], "governance.timeline");
  const orderId = raw.orderId === undefined ? undefined : safeId(raw.orderId, "orderId");
  const limit = raw.limit === undefined ? undefined : intOf(raw.limit, "limit", 1);
  if (limit !== undefined && limit > 200) throw unprocessable("limit 不能超过 200");
  return { ...domainOf(raw), ...(orderId !== undefined ? { orderId } : {}), ...(limit !== undefined ? { limit } : {}) };
}

export function parseSteer(raw: Rec): G.Domain & { orderId: string; message: string } {
  exactKeys(raw, [...DOMAIN_KEYS, "orderId", "message"], "governance.steer");
  return { ...domainOf(raw), orderId: safeId(raw.orderId, "orderId"), message: textOf(raw.message, "message").trim() };
}

export function parseBoardPost(raw: Rec): G.Domain & {
  orderId?: string;
  kind: BoardMessageKind;
  body: string;
  mentions: string[];
  attachments?: BoardAttachment[];
  idempotencyKey?: string;
} {
  exactKeys(raw, [...DOMAIN_KEYS, "orderId", "kind", "body", "mentions", "attachments", "idempotencyKey"], "governance.board_post");
  const domain = domainOf(raw);
  const orderId = raw.orderId === undefined ? undefined : safeId(raw.orderId, "orderId");
  const idempotencyKey = raw.idempotencyKey === undefined ? undefined : textOf(raw.idempotencyKey, "idempotencyKey");
  let validated: ReturnType<typeof validateBoardPostInput>;
  try {
    validated = validateBoardPostInput({
      body: raw.body,
      ...(raw.kind !== undefined ? { kind: raw.kind } : {}),
      ...(orderId !== undefined ? { orderId } : {}),
      ...(raw.mentions !== undefined ? { mentions: raw.mentions } : {}),
      ...(raw.attachments !== undefined ? { attachments: raw.attachments } : {}),
    });
  } catch (err) {
    throw unprocessable(messageOf(err));
  }
  return {
    ...domain,
    kind: validated.kind,
    body: validated.body,
    mentions: validated.mentions,
    ...(validated.orderId !== undefined ? { orderId: validated.orderId } : {}),
    ...(validated.attachments !== undefined ? { attachments: validated.attachments } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
}

export function parseAmendOrder(raw: Rec): G.Domain & {
  orderId: string;
  note: string;
  expectedRevision?: number;
  idempotencyKey?: string;
} {
  exactKeys(raw, [...DOMAIN_KEYS, "orderId", "note", "expectedRevision", "idempotencyKey"], "governance.amend_order");
  const note = textOf(raw.note, "note").trim();
  if (note.length > MAX_BOARD_BODY_CHARS) throw unprocessable(`note 长度不能超过 ${MAX_BOARD_BODY_CHARS} 字符`);
  const expectedRevision = raw.expectedRevision === undefined ? undefined : intOf(raw.expectedRevision, "expectedRevision", 1);
  const idempotencyKey = raw.idempotencyKey === undefined ? undefined : textOf(raw.idempotencyKey, "idempotencyKey");
  return {
    ...domainOf(raw),
    orderId: safeId(raw.orderId, "orderId"),
    note,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
}

type ParsedWorktreeLandOpts = {
  landMode?: "working_tree" | "branch_commit";
  branchName?: string;
  commitMessage?: string;
  forceOverrideOwnedPaths?: boolean;
};

const WORKTREE_LAND_OPT_KEYS = ["landMode", "branchName", "commitMessage", "forceOverrideOwnedPaths"] as const;

function parseWorktreeLandOptions(raw: Rec): ParsedWorktreeLandOpts {
  const landMode = raw.landMode === undefined ? undefined : oneOf(raw.landMode, ["working_tree", "branch_commit"] as const, "landMode");
  const branchName = raw.branchName === undefined ? undefined : textOf(raw.branchName, "branchName").trim();
  const commitMessage = raw.commitMessage === undefined ? undefined : textOf(raw.commitMessage, "commitMessage").trim();
  const forceOverrideOwnedPaths = raw.forceOverrideOwnedPaths === undefined ? undefined : boolOf(raw.forceOverrideOwnedPaths, "forceOverrideOwnedPaths");
  return {
    ...(landMode !== undefined ? { landMode } : {}),
    ...(branchName !== undefined ? { branchName } : {}),
    ...(commitMessage !== undefined ? { commitMessage } : {}),
    ...(forceOverrideOwnedPaths !== undefined ? { forceOverrideOwnedPaths } : {}),
  };
}

function parseOptionalOrderIds(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) throw unprocessable("orderIds 必须是非空字符串数组");
  return raw.map((item, idx) => safeId(item, `orderIds[${idx}]`));
}

export function parseWorktreeOp(raw: Rec, method: string): G.Domain & { runId: string } & ParsedWorktreeLandOpts {
  const allowOpts = method === "governance.land_worktree";
  exactKeys(raw, allowOpts ? [...DOMAIN_KEYS, "runId", ...WORKTREE_LAND_OPT_KEYS] : [...DOMAIN_KEYS, "runId"], method);
  return { ...domainOf(raw), runId: safeId(raw.runId, "runId"), ...(allowOpts ? parseWorktreeLandOptions(raw) : {}) };
}

export function parseWorktreeLandOrder(raw: Rec): G.Domain & { orderId?: string; orderIds?: string[] } & ParsedWorktreeLandOpts {
  exactKeys(raw, [...DOMAIN_KEYS, "orderId", "orderIds", ...WORKTREE_LAND_OPT_KEYS], "governance.worktree_land_order");
  const orderId = raw.orderId === undefined ? undefined : safeId(raw.orderId, "orderId");
  const orderIds = parseOptionalOrderIds(raw.orderIds);
  if (orderId === undefined && orderIds === undefined) throw unprocessable("governance.worktree_land_order 至少需要提供 orderId 或 orderIds");
  return { ...domainOf(raw), ...(orderId !== undefined ? { orderId } : {}), ...(orderIds !== undefined ? { orderIds } : {}), ...parseWorktreeLandOptions(raw) };
}

export function parseWorktreeDiff(raw: Rec): G.Domain & { runId?: string; orderId?: string; orderIds?: string[]; maxPatchBytes?: number } {
  exactKeys(raw, [...DOMAIN_KEYS, "runId", "orderId", "orderIds", "maxPatchBytes"], "governance.worktree_diff");
  const runId = raw.runId === undefined ? undefined : safeId(raw.runId, "runId");
  const orderId = raw.orderId === undefined ? undefined : safeId(raw.orderId, "orderId");
  const orderIds = parseOptionalOrderIds(raw.orderIds);
  const maxPatchBytes = raw.maxPatchBytes === undefined ? undefined : intOf(raw.maxPatchBytes, "maxPatchBytes", 1024);
  return {
    ...domainOf(raw),
    ...(runId !== undefined ? { runId } : {}),
    ...(orderId !== undefined ? { orderId } : {}),
    ...(orderIds !== undefined ? { orderIds } : {}),
    ...(maxPatchBytes !== undefined ? { maxPatchBytes } : {}),
  };
}

export function parseMissionVaultRead(raw: Rec): G.Domain & { orderId: string; file?: string } {
  exactKeys(raw, [...DOMAIN_KEYS, "orderId", "file"], "governance.mission_vault_read");
  const file = raw.file === undefined ? undefined : textOf(raw.file, "file").trim();
  return {
    ...domainOf(raw),
    orderId: safeId(raw.orderId, "orderId"),
    ...(file !== undefined ? { file } : {}),
  };
}

export function parseMissionVaultUpdate(raw: Rec): G.Domain & {
  orderId: string;
  file: string;
  content?: string;
  appendText?: string;
  mode?: "replace" | "append";
  expectedRevision?: number;
} {
  exactKeys(
    raw,
    [...DOMAIN_KEYS, "orderId", "file", "content", "appendText", "mode", "expectedRevision"],
    "governance.mission_vault_update",
  );
  const mode = raw.mode === undefined ? undefined : oneOf(raw.mode, ["replace", "append"] as const, "mode");
  const content = raw.content === undefined
    ? undefined
    : typeof raw.content === "string"
      ? raw.content
      : (() => { throw unprocessable("content 必须是字符串"); })();
  const appendText = raw.appendText === undefined ? undefined : textOf(raw.appendText, "appendText").trim();
  const expectedRevision = raw.expectedRevision === undefined ? undefined : intOf(raw.expectedRevision, "expectedRevision", 1);
  if (content === undefined && appendText === undefined) {
    throw unprocessable("governance.mission_vault_update 必须提供 content 或 appendText");
  }
  return {
    ...domainOf(raw),
    orderId: safeId(raw.orderId, "orderId"),
    file: textOf(raw.file, "file").trim(),
    ...(content !== undefined ? { content } : {}),
    ...(appendText !== undefined ? { appendText } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };
}

export function contentHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function userReceiptKey(sessionRef: string, actionId: string): string {
  return canonicalJson(["user", sessionRef, actionId]);
}

export function startReceiptKey(orderId: string): string {
  return canonicalJson(["system", `start/${orderId}`, `start/${orderId}`]);
}

export function startActionResultKey(domain: G.Domain, sessionRef: string, actionId: string): string {
  return canonicalJson([domain.rootGraphId, domain.branchId, sessionRef, actionId]);
}

export function requireOrder(state: Projection, orderId: string): G.OrderWrite {
  const write = state.orders.get(orderId);
  if (!write) throw notFound(`任务不存在：${orderId}`);
  return write;
}

function relatedEffectIds(state: Projection, receipt: G.Receipt): string[] {
  const ids = new Set<string>();
  if (state.effects.has(receipt.actionId)) ids.add(receipt.actionId);
  if (receipt.ref !== undefined) {
    const request = state.requests.get(receipt.ref);
    if (request?.input.kind === "graph") {
      const preview = state.previews.get(request.input.previewRef);
      if (preview) ids.add(preview.batch.actionId);
    }
  }
  return [...ids];
}

type FailedResult = Extract<G.EffectResult, { state: "failed" | "unknown" }>;

function isFailedResult(result: G.EffectResult | undefined): result is FailedResult {
  return result !== undefined && (result.state === "failed" || result.state === "unknown");
}

function recoveryFor(result: FailedResult): string {
  switch (result.code) {
    case "conflict": return "刷新视图并基于最新修订重新提交";
    case "stale_preview": return "重新预演并取得新的 previewRef 后再批准";
    case "unauthorized": return "补充权限申请，或由上级调整授权策略后重试";
    case "validation": return "修正批次内容或输入后重新提交";
    case "ambiguous": return "先核对图修订与运行记录，确认结果后再决定是否用同一动作键重试";
    default: return result.state === "unknown"
      ? "先核对图修订与运行记录，确认结果后再决定是否重试"
      : "核对失败原因后重新提交";
  }
}

export function actionView(state: Projection, receipt: G.Receipt): G.ActionView {
  const effectIds = relatedEffectIds(state, receipt);
  const results = effectIds.flatMap((id) => {
    const result = state.results.get(id);
    return result === undefined ? [] : [result];
  });
  const pending = effectIds.some((id) => state.effects.has(id) && !state.results.has(id));
  let stateName: G.ActionView["state"] = receipt.outcome === "applied" ? "applied" : "pending";
  if (pending) stateName = "pending";
  else if (results.some((result) => result.state === "failed")) stateName = "failed";
  else if (results.some((result) => result.state === "unknown")) stateName = "unknown";

  const refs: Record<string, string> = {};
  for (const result of results) {
    if (result.state === "committed") refs[result.effectId] = result.ref;
  }
  const view: G.ActionView = { receipt: structuredClone(receipt), state: stateName };
  if (Object.keys(refs).length > 0) view.refs = refs;

  const failed = results.find(isFailedResult);
  if ((stateName === "failed" || stateName === "unknown") && failed !== undefined) {
    const order = state.orders.get(receipt.orderId)?.order;
    view.diagnostic = {
      source: `effect:${failed.effectId}`,
      cause: failed.reason,
      impact: order?.hold === "blocked"
        ? `任务 ${receipt.orderId} 已进入阻塞等待，需要人工核对后再放行`
        : `仅动作 ${receipt.actionId} 未生效，任务历史与已提交结果保持不变`,
      recovery: recoveryFor(failed),
    };
  } else if (stateName === "pending" && receipt.outcome === "blocked") {
    view.diagnostic = {
      source: `receipt:${receipt.actionId}`,
      cause: "动作被阻塞，尚未提交",
      impact: `任务 ${receipt.orderId} 保持现状，没有产生新的副作用`,
      recovery: "先处理阻塞条件（预算、上级决定或人工确认），再用同一动作键重试",
    };
  }
  return view;
}
