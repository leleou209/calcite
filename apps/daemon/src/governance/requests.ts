import {
  canonicalDeepEqual,
  canonicalJson,
  parseEscalationLink,
  parseTaskReferences,
  sha256Hex,
  type Governance as G,
} from "@calcite/contract";
import { isRecord, unexpectedKey } from "./validate-input.ts";

/** 图申请由预演服务产生，调用方只能引用，不能提交 GraphOp / ScopeBatch。 */
export type GraphRequest = Extract<G.RequestRecord["input"], { kind: "graph" }>;
export type RetireRequest = { kind: "retire"; reason: string; stepId?: string; memberRefs: string[] };
export type SupportedRequestInput =
  | Extract<G.RequestInput, { kind: "budget" }>
  | Extract<G.RequestInput, { kind: "support" }>
  | Extract<G.RequestInput, { kind: "permission" }>
  | RetireRequest
  | GraphRequest;

const REQUEST_KEYS: Record<G.RequestInput["kind"] | "graph", readonly string[]> = {
  budget: ["kind", "reason", "stepId", "additionalMicros"],
  support: ["kind", "reason", "stepId", "question", "references", "threadId", "escalatedFrom", "options", "recommendation"],
  permission: ["kind", "reason", "stepId", "requestedPrefabIds"],
  retire: ["kind", "reason", "stepId", "memberRefs"],
  share: ["kind", "reason", "stepId", "memberRefs"],
  experience: ["kind", "reason", "stepId", "evidenceRefs", "lesson"],
  graph: ["kind", "reason", "previewRef", "expected"],
};

const POLICY_KEYS = [
  "policy", "allowedPrefabIds", "allowCreation", "allowDelegation",
  "humanFinalReview", "policyRevision",
] as const;

const REVISION_KEYS = ["version", "minorSeq", "hash", "authorityHash"] as const;
const RESOLUTION_KEYS = ["requestId", "expectedRequestRevision", "digest", "outcome", "reason", "references", "nextGuidance"] as const;

function requireText(value: unknown, message: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(message);
  return value;
}

function requireInt(value: unknown, message: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new Error(message);
  return value;
}

function parseRevision(value: unknown): G.Revision {
  if (!isRecord(value) || unexpectedKey(value, REVISION_KEYS) !== undefined) {
    throw new Error("图修订信息不完整");
  }
  return {
    version: requireInt(value.version, "图修订信息不完整", 0),
    minorSeq: requireInt(value.minorSeq, "图修订信息不完整", 0),
    hash: requireText(value.hash, "图修订信息不完整"),
    authorityHash: requireText(value.authorityHash, "图修订信息不完整"),
  };
}

function permissionIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error("权限申请至少需要一个预制件");
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error("权限申请包含无效的预制件");
    if (seen.has(item)) throw new Error("预制件不能重复");
    seen.add(item);
    ids.push(item);
  }
  return ids;
}

function memberRefIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) throw new Error("退役申请至少需要一个目标成员或工人引用");
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error("退役申请包含无效的成员或工人引用");
    const trimmed = item.trim();
    if (seen.has(trimmed)) throw new Error("退役申请的目标引用不能重复");
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

/**
 * 严格校验申请内容：只允许契约列出的字段，防止用额外字段夹带策略或图操作。
 * 当前开放 budget / support / permission / retire / graph；share / experience 仍拒绝。
 */
export function parseRequestInput(raw: unknown): SupportedRequestInput {
  if (!isRecord(raw)) throw new Error("申请内容不完整");
  const kind = raw.kind;
  if (typeof kind !== "string") throw new Error("申请类型缺失");
  if (kind === "share" || kind === "experience") {
    throw new Error("当前阶段不支持该申请类型");
  }
  if (!Object.hasOwn(REQUEST_KEYS, kind)) throw new Error("不支持的申请类型");
  const allowed = REQUEST_KEYS[kind as keyof typeof REQUEST_KEYS];
  if (unexpectedKey(raw, allowed) !== undefined) {
    if (kind === "graph") throw new Error("图申请不能由调用方拼装操作");
    if (kind === "permission" && POLICY_KEYS.some(key => Object.hasOwn(raw, key))) {
      throw new Error("权限申请不能携带策略字段，请另走 governance.policy");
    }
    throw new Error("申请内容包含未支持的字段");
  }
  const reason = requireText(raw.reason, "申请原因不能为空");
  const stepId = Object.hasOwn(raw, "stepId")
    ? requireText(raw.stepId, "申请所引用的步骤不能为空")
    : undefined;
  const step = stepId === undefined ? {} : { stepId };

  if (kind === "budget") {
    return {
      kind, reason, ...step,
      additionalMicros: requireInt(raw.additionalMicros, "预算金额必须是正整数微美元", 1),
    };
  }
  if (kind === "support") {
    const references = Object.hasOwn(raw, "references") && raw.references !== undefined
      ? parseTaskReferences(raw.references) : undefined;
    const threadId = Object.hasOwn(raw, "threadId") && raw.threadId !== undefined
      ? requireText(raw.threadId, "关联线程编号不能为空") : undefined;
    const escalatedFrom = Object.hasOwn(raw, "escalatedFrom") && raw.escalatedFrom !== undefined
      ? parseEscalationLink(raw.escalatedFrom) : undefined;
    let options: string[] | undefined;
    if (Object.hasOwn(raw, "options") && raw.options !== undefined) {
      if (!Array.isArray(raw.options) || !raw.options.length) {
        throw new Error("备选方案列表不能为空");
      }
      options = raw.options.map(item => requireText(item, "备选方案项不能为空"));
    }
    const recommendation = Object.hasOwn(raw, "recommendation") && raw.recommendation !== undefined
      ? requireText(raw.recommendation, "推荐意见不能为空") : undefined;
    return {
      kind, reason, ...step, question: requireText(raw.question, "求助问题不能为空"),
      ...(references?.length ? { references } : {}),
      ...(threadId ? { threadId } : {}),
      ...(escalatedFrom ? { escalatedFrom } : {}),
      ...(options ? { options } : {}),
      ...(recommendation ? { recommendation } : {}),
    };
  }
  if (kind === "permission") {
    return { kind, reason, ...step, requestedPrefabIds: permissionIds(raw.requestedPrefabIds) };
  }
  if (kind === "retire") {
    return { kind, reason, ...step, memberRefs: memberRefIds(raw.memberRefs) };
  }
  return {
    kind: "graph", reason,
    previewRef: requireText(raw.previewRef, "图申请必须提供 previewRef"),
    expected: parseRevision(raw.expected),
  };
}

function digestInput(input: SupportedRequestInput): unknown {
  if (input.kind === "permission") {
    return { ...input, requestedPrefabIds: [...input.requestedPrefabIds].sort() };
  }
  if (input.kind === "retire") {
    return { ...input, memberRefs: [...input.memberRefs].sort() };
  }
  return input;
}

function requestDigest(
  orderId: string,
  attempt: number,
  requester: G.Endpoint | "user",
  recipient: G.Endpoint | "user",
  input: SupportedRequestInput,
): string {
  return sha256Hex(canonicalJson({
    orderId, attempt, requester, recipient, input: digestInput(input),
  }));
}

/** 申请 id 由动作编号确定性派生，便于同键幂等与 G15 去重。 */
export function requestIdFor(actionId: string): string {
  if (typeof actionId !== "string" || !actionId.trim()) throw new Error("申请动作编号不能为空");
  return `req_${sha256Hex(canonicalJson(["governance.request", actionId])).slice(0, 32)}`;
}

/**
 * 申请内容摘要（与 createRequest 内部完全同一算法）。
 * 宿主用它按 (orderId, digest) 做时间窗去重；已解决申请不能复用同一 digest。
 */
export function digestOfRequestInput(
  orderId: string,
  attempt: number,
  requester: G.Endpoint | "user",
  recipient: G.Endpoint | "user",
  input: G.RequestInput,
): string {
  return requestDigest(orderId, attempt, requester, recipient, parseRequestInput(input));
}

function sameIdentity(a: G.Endpoint | "user", b: G.Endpoint | "user"): boolean {
  if (a === "user" || b === "user") return a === b;
  return canonicalDeepEqual(a, b);
}

function assertAvailable(balance: G.Balance, amount: number, parentOrderId?: string): void {
  if (!isRecord(balance) || (parentOrderId !== undefined && balance.orderId !== parentOrderId) ||
      typeof balance.available !== "number" || !Number.isSafeInteger(balance.available) ||
      balance.available < 0) {
    throw new Error("上级余额信息不完整，无法校验预算申请");
  }
  if (amount > balance.available) throw new Error("申请额度超过直属上级可用余额");
}

export interface CreateRequestOptions {
  /** 直属上级的 OrderWrite；根任务不需要。 */
  parent?: G.OrderWrite;
  /** 子任务预算增额必须提供上级当前余额。 */
  parentBalance?: G.Balance;
  /** 当前可授予的预制件上限；提供时 permission 申请必须是其子集。 */
  allowedPrefabIds?: readonly string[];
  /** 当前管辖范围内允许退役的目标节点/工人引用上限；提供时 retire 申请必须是其子集。 */
  retirableMemberRefs?: readonly string[];
  /**
   * 受控接收者覆盖：仅允许“根任务且无直属上级”的图/求助/退役申请 → user。
   * 根任务的负责人就是助手本人，若沿用 issuer 会撞上“不能向自己提交申请”；
   * 这几类申请需要能由用户决定，因此只对这一种组合开放覆盖。
   */
  recipient?: G.Endpoint | "user";
  /** 同一动作编号已创建的申请；用于幂等/冲突判定。 */
  prior?: G.RequestRecord;
}

/**
 * 创建一份待决申请。纯函数：不读写文件、不访问 store、不修改入参。
 * 接收者固定为直属上级；根任务的预算增额只能由用户或助手根处理。
 */
export function createRequest(
  current: G.OrderWrite,
  requester: G.Endpoint | "user",
  input: G.RequestInput | GraphRequest,
  actionId: string,
  options: CreateRequestOptions = {},
): G.RequestRecord {
  const id = requestIdFor(actionId);
  if (!current || typeof current !== "object" || !current.order) throw new Error("当前任务不完整");
  const order = current.order;
  if (typeof order.id !== "string" || !order.id.trim() ||
      typeof order.attempt !== "number" || !Number.isSafeInteger(order.attempt) || order.attempt < 1) {
    throw new Error("当前任务不完整");
  }
  if (order.status === "accepted" || order.status === "cancelled" || order.status === "superseded") {
    throw new Error("任务已结束，不能提交申请");
  }
  const normalized = parseRequestInput(input);
  if (normalized.kind !== "graph" && normalized.stepId !== undefined &&
      !current.steps.some(step => step.id === normalized.stepId)) {
    throw new Error("申请所引用的步骤不属于本任务");
  }
  if (requester !== "user" && !canonicalDeepEqual(requester, order.assignee)) {
    throw new Error("申请者与当前任务负责人不一致");
  }

  const parentRef = order.parent;
  if (parentRef) {
    if (!options.parent) throw new Error("缺少对应的上级委派");
    const parent = options.parent;
    const step = parent.steps.find(s => s.id === parentRef.stepId);
    if (parent.order.id !== parentRef.orderId ||
        !canonicalDeepEqual(parent.order.assignee, order.issuer) ||
        !step || step.execution?.kind !== "child" || step.execution.orderId !== order.id) {
      throw new Error("申请对应的上级委派不匹配");
    }
  } else if (options.parent) {
    throw new Error("根任务不能指定上级任务");
  }
  if (requester === "user" && parentRef) throw new Error("用户申请必须由根助手转送");

  if (options.recipient !== undefined &&
      (parentRef || (normalized.kind !== "graph" && normalized.kind !== "support" && normalized.kind !== "retire") ||
       options.recipient !== "user")) {
    throw new Error("只有根任务的图申请、求助申请或退役申请可以指定接收者为用户");
  }
  const recipient: G.Endpoint | "user" = options.recipient ?? (parentRef ? options.parent!.order.assignee : order.issuer);
  if (sameIdentity(requester, recipient)) throw new Error("不能向自己提交申请");
  if (!parentRef && normalized.kind === "budget" &&
      (typeof recipient === "string" || recipient.kind !== "assistant")) {
    throw new Error("根任务预算增额只能由用户或助手根批准");
  }
  if (normalized.kind === "budget" && parentRef) {
    if (!options.parentBalance) throw new Error("缺少直属上级余额，无法校验预算申请");
    assertAvailable(options.parentBalance, normalized.additionalMicros, parentRef.orderId);
  }
  if (normalized.kind === "permission" && options.allowedPrefabIds) {
    const allowed = new Set(options.allowedPrefabIds);
    if (normalized.requestedPrefabIds.some(prefabId => !allowed.has(prefabId))) {
      throw new Error("申请的权限超出当前授权范围");
    }
  }
  if (normalized.kind === "retire" && options.retirableMemberRefs) {
    const retirable = new Set(options.retirableMemberRefs);
    if (normalized.memberRefs.some(ref => !retirable.has(ref))) {
      throw new Error("申请退役的目标超出当前管辖范围");
    }
  }

  const digest = requestDigest(order.id, order.attempt, requester, recipient, normalized);
  if (options.prior) {
    const prior = options.prior;
    if (prior.id !== id || prior.digest !== digest ||
        prior.orderId !== order.id || prior.attempt !== order.attempt ||
        !sameIdentity(prior.requester, requester) || !sameIdentity(prior.recipient, recipient)) {
      throw new Error("同一动作编号的申请内容不一致");
    }
    return structuredClone(prior);
  }

  return {
    id, orderId: order.id, attempt: order.attempt, revision: 1,
    requester: structuredClone(requester), recipient: structuredClone(recipient),
    digest, state: "pending", input: normalized,
  };
}

function parseResolution(raw: unknown): G.Resolution {
  if (!isRecord(raw) || unexpectedKey(raw, RESOLUTION_KEYS) !== undefined) {
    throw new Error("决定内容不完整或包含未支持的字段");
  }
  const requestId = requireText(raw.requestId, "申请编号不能为空");
  const expectedRequestRevision = requireInt(raw.expectedRequestRevision, "申请版本无效", 1);
  const digest = requireText(raw.digest, "申请摘要不能为空");
  if (raw.outcome !== "approve" && raw.outcome !== "reject" && raw.outcome !== "answer") {
    throw new Error("不支持的决定结果");
  }
  if (typeof raw.reason !== "string") throw new Error("请填写决定原因");
  const references = Object.hasOwn(raw, "references") && raw.references !== undefined
    ? parseTaskReferences(raw.references) : undefined;
  const nextGuidance = Object.hasOwn(raw, "nextGuidance") && raw.nextGuidance !== undefined
    ? requireText(raw.nextGuidance, "后续指引不能为空") : undefined;
  return {
    requestId, expectedRequestRevision, digest, outcome: raw.outcome, reason: raw.reason,
    ...(references?.length ? { references } : {}),
    ...(nextGuidance ? { nextGuidance } : {}),
  };
}

export interface ResolveRequestOptions {
  /** 真实用户决定时由宿主确认其权限。 */
  userAuthorized?: boolean;
  /** 子任务预算增额必须提供上级当前余额。 */
  parentBalance?: G.Balance;
  /** 当前可授予的预制件上限；批准 permission 时必须提供。 */
  grantablePrefabIds?: readonly string[];
  /** 当前管辖范围内允许退役的目标节点/工人引用上限；批准 retire 时若提供则强校验子集。 */
  retirableMemberRefs?: readonly string[];
  /** 图的实时预演；批准 graph 时必须提供且与申请绑定值一致。 */
  preview?: { previewRef: string; expected: G.Revision };
  /** 任务当前尝试；与申请记录不一致即视为过期。 */
  orderAttempt?: number;
  /** 授权已被撤回。 */
  revoked?: boolean;
}

export interface RequestDecision {
  request: G.RequestRecord;
  requests: G.RequestRecord[];
  resolutions: G.Resolution[];
  ledger: G.BudgetOp[];
}

/**
 * 决定一份申请。批准只表示可执行，applied/failed 由执行回执用 completeRequest 回填。
 * 纯函数：不修改 record / resolution，不访问存储。
 */
export function resolveRequest(
  record: G.RequestRecord,
  decider: G.Endpoint | "user",
  resolution: G.Resolution,
  options: ResolveRequestOptions = {},
): RequestDecision {
  if (!record || typeof record !== "object") throw new Error("申请记录不完整");
  const decision = parseResolution(resolution as unknown);
  if (decision.requestId !== record.id) throw new Error("申请编号不匹配");
  if (decision.expectedRequestRevision !== record.revision) {
    throw new Error("申请版本已变化，请刷新后再决定");
  }
  if (record.state !== "pending") throw new Error("申请已决定或失效，不能重复决定");
  if (decision.digest !== record.digest) throw new Error("申请摘要不一致，请刷新后重新核对");
  if (options.revoked) throw new Error("申请授权已被撤回，不能再作决定");
  if (options.orderAttempt !== undefined && options.orderAttempt !== record.attempt) {
    throw new Error("申请已随任务尝试失效");
  }
  const input = parseRequestInput(record.input);
  if (input.kind !== "support" && decision.outcome === "answer") {
    throw new Error("只有求助申请可以回答");
  }
  if ((decision.outcome === "reject" || decision.outcome === "answer") && !decision.reason.trim()) {
    throw new Error("请填写决定原因");
  }
  if (sameIdentity(record.requester, decider)) {
    throw new Error("不能批准或否决自己提交的申请");
  }
  const recipientIsUser = record.recipient === "user";
  const recipientMatches = !recipientIsUser && decider !== "user" &&
    canonicalDeepEqual(record.recipient, decider);
  const userAuthorized = decider === "user" &&
    (recipientIsUser || options.userAuthorized === true);
  if (!recipientMatches && !userAuthorized) throw new Error("无权决定该申请");

  if (decision.outcome === "approve") {
    if (input.kind === "budget") {
      // 接申请时根增额只能发给用户/助手根，因此接收者身份即可判定层级。
      const rootBudget = record.recipient === "user" || record.recipient.kind === "assistant";
      if (rootBudget) {
        if (decider !== "user" && decider.kind !== "assistant") {
          throw new Error("根任务预算增额只能由用户或助手根批准");
        }
      } else {
        if (!options.parentBalance) throw new Error("缺少直属上级余额，无法批准预算申请");
        assertAvailable(options.parentBalance, input.additionalMicros);
      }
    } else if (input.kind === "permission") {
      if (!options.grantablePrefabIds) throw new Error("缺少可授予范围，无法批准权限申请");
      const grantable = new Set(options.grantablePrefabIds);
      if (input.requestedPrefabIds.some(prefabId => !grantable.has(prefabId))) {
        throw new Error("申请的权限超出可授予范围");
      }
    } else if (input.kind === "retire") {
      if (options.retirableMemberRefs !== undefined) {
        const retirable = new Set(options.retirableMemberRefs);
        if (input.memberRefs.some(ref => !retirable.has(ref))) {
          throw new Error("申请退役的目标超出当前管辖范围");
        }
      }
    } else if (input.kind === "graph") {
      if (!options.preview) throw new Error("缺少当前预览信息，无法批准图申请");
      if (options.preview.previewRef !== input.previewRef ||
          !canonicalDeepEqual(options.preview.expected, input.expected)) {
        throw new Error("图预览已变化，请重新预演");
      }
    }
  }

  const updated = structuredClone(record);
  updated.state = decision.outcome === "reject" ? "rejected" : "approved";
  updated.revision = record.revision + 1;
  updated.input = structuredClone(input);
  const ledger = decision.outcome === "approve" && input.kind === "budget" ? [budgetGrant(updated)] : [];
  return {
    request: updated,
    requests: [updated],
    resolutions: [structuredClone(decision)],
    ledger,
  };
}

/** 预算批准的纯构造：只允许对已批准的 budget 申请生成 grant。 */
export function budgetGrant(
  request: G.RequestRecord,
  approvalId?: string,
  entryId?: string,
): G.BudgetOp {
  if (request.state !== "approved") throw new Error("预算申请尚未批准");
  if (request.input.kind !== "budget") throw new Error("该申请不是预算申请");
  const approval = typeof approvalId === "string" && approvalId.trim() ? approvalId : `grant:${request.id}`;
  const entry = typeof entryId === "string" && entryId.trim() ? entryId : `entry:${request.id}`;
  return {
    kind: "grant",
    accountId: request.orderId,
    reservationId: `grant:${request.id}`,
    micros: request.input.additionalMicros,
    entryId: entry,
    approvalId: approval,
  };
}

export type RequestInvalidation =
  | { kind: "baseline"; baselineRevision: number; currentRevision: number }
  | { kind: "policy"; expectedRevision: number; currentRevision: number }
  | { kind: "member"; memberRef: string; status: "removed" | "archived" }
  | { kind: "prefab"; prefabId: string; expectedHash: string; currentHash: string }
  | { kind: "preview"; previewRef?: string; expected?: G.Revision; current?: G.Revision }
  | { kind: "deadline"; dueMs: number; nowMs: number }
  | { kind: "revoked"; reason?: string };

export interface RequestAudit {
  requestId: string;
  orderId: string;
  attempt: number;
  from: G.RequestRecord["state"];
  to: G.RequestRecord["state"];
  fromRevision: number;
  reason: string;
}

export interface RequestExpiry {
  request: G.RequestRecord;
  /** 失效前的完整记录，保留历史。 */
  original: G.RequestRecord;
  requests: G.RequestRecord[];
  reason: string;
  audit: RequestAudit;
}

function changedRevision(expected: unknown, current: unknown, unchanged: string): void {
  if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0 ||
      typeof current !== "number" || !Number.isSafeInteger(current) || current < 0) {
    throw new Error("版本信息不完整");
  }
  if (expected === current) throw new Error(unchanged);
}

function evaluateInvalidation(
  input: SupportedRequestInput,
  cause: RequestInvalidation,
): { state: "expired" | "rejected"; reason: string } {
  switch (cause.kind) {
    case "baseline":
      changedRevision(cause.baselineRevision, cause.currentRevision, "任务基线未变化");
      return { state: "expired", reason: "申请所依据的任务基线已变化，请重新读取后再提交" };
    case "policy":
      changedRevision(cause.expectedRevision, cause.currentRevision, "策略版本未变化");
      return { state: "expired", reason: "策略或权限版本已变化，原申请失效" };
    case "member":
      if (typeof cause.memberRef !== "string" || !cause.memberRef.trim()) {
        throw new Error("成员信息不完整");
      }
      if (cause.status !== "removed" && cause.status !== "archived") {
        throw new Error("成员状态无效");
      }
      return {
        state: "expired",
        reason: cause.status === "removed" ? "申请涉及的成员已被移除" : "申请涉及的成员已被归档",
      };
    case "prefab":
      if (input.kind !== "permission" && input.kind !== "graph") {
        throw new Error("该申请未引用预制件");
      }
      if (typeof cause.prefabId !== "string" || !cause.prefabId.trim() ||
          typeof cause.expectedHash !== "string" || !cause.expectedHash.trim() ||
          typeof cause.currentHash !== "string" || !cause.currentHash.trim()) {
        throw new Error("预制件摘要信息不完整");
      }
      if (cause.expectedHash === cause.currentHash) throw new Error("预制件摘要未变化");
      return { state: "expired", reason: "预制件摘要已变化，原申请失效" };
    case "preview": {
      if (input.kind !== "graph") throw new Error("只有图申请绑定预览");
      if ((cause.expected === undefined) !== (cause.current === undefined)) {
        throw new Error("预览信息不完整");
      }
      const refChanged = cause.previewRef !== undefined &&
        (typeof cause.previewRef !== "string" || !cause.previewRef.trim() || cause.previewRef !== input.previewRef);
      let revisionChanged = false;
      if (cause.expected !== undefined && cause.current !== undefined) {
        revisionChanged = !canonicalDeepEqual(parseRevision(cause.expected), parseRevision(cause.current));
      }
      if (!refChanged && !revisionChanged) throw new Error("图预览未变化");
      return { state: "expired", reason: "图预览内容已变化，请重新预演" };
    }
    case "deadline":
      if (typeof cause.dueMs !== "number" || !Number.isSafeInteger(cause.dueMs) || cause.dueMs < 0 ||
          typeof cause.nowMs !== "number" || !Number.isSafeInteger(cause.nowMs) || cause.nowMs < 0) {
        throw new Error("期限信息不完整");
      }
      if (cause.nowMs <= cause.dueMs) throw new Error("申请尚未超过期限");
      return { state: "expired", reason: "申请已超过期限" };
    case "revoked":
      return {
        state: "rejected",
        reason: typeof cause.reason === "string" && cause.reason.trim()
          ? cause.reason : "申请授权已被撤回",
      };
    default:
      throw new Error("不支持的失效原因");
  }
}

/**
 * 使申请失效：基线/策略/成员/预制件/预览/期限变化 → expired，撤权 → rejected。
 * 保留原记录与原因；输入对象不被修改。
 */
export function expireRequest(
  record: G.RequestRecord,
  invalidation: RequestInvalidation,
): RequestExpiry {
  if (!record || typeof record !== "object") throw new Error("申请记录不完整");
  if (record.state !== "pending" && record.state !== "approved") {
    throw new Error("申请已结束，不能再次失效");
  }
  const input = parseRequestInput(record.input);
  const outcome = evaluateInvalidation(input, invalidation);
  const original = structuredClone(record);
  const request = structuredClone(record);
  request.state = outcome.state;
  request.revision = record.revision + 1;
  request.input = structuredClone(input);
  return {
    request,
    original,
    requests: [request],
    reason: outcome.reason,
    audit: {
      requestId: record.id, orderId: record.orderId, attempt: record.attempt,
      from: record.state, to: outcome.state, fromRevision: record.revision, reason: outcome.reason,
    },
  };
}

export type RequestOutcome =
  | { state: "applied"; ref?: string }
  | { state: "failed"; reason: string };

export interface RequestCompletion {
  request: G.RequestRecord;
  requests: G.RequestRecord[];
  ref?: string;
  reason?: string;
}

/** 执行回执回填：只有 approved 的申请可以进入 applied / failed。 */
export function completeRequest(
  record: G.RequestRecord,
  outcome: RequestOutcome,
): RequestCompletion {
  if (!record || typeof record !== "object") throw new Error("申请记录不完整");
  if (record.state !== "approved") throw new Error("只有已批准的申请可以回填执行结果");
  const request = structuredClone(record);
  request.revision = record.revision + 1;
  if (outcome.state === "applied") {
    if (outcome.ref !== undefined && (typeof outcome.ref !== "string" || !outcome.ref.trim())) {
      throw new Error("执行结果引用无效");
    }
    request.state = "applied";
    return { request, requests: [request], ...(outcome.ref ? { ref: outcome.ref } : {}) };
  }
  if (outcome.state !== "failed" || typeof outcome.reason !== "string" || !outcome.reason.trim()) {
    throw new Error("请填写执行失败原因");
  }
  request.state = "failed";
  return { request, requests: [request], reason: outcome.reason };
}