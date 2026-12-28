/**
 * Governance RPC client-side input validators and transport adapter.
 */
import type { Governance } from "@calcite/contract";
import type { DaemonTransport } from "../transport.ts";
import {
  DaemonError,
  type GovernanceActionParams,
  type GovernanceActionResult,
  type GovernanceApi,
  type GovernanceControlParams,
  type GovernanceControlResult,
  type GovernancePolicyParams,
  type GovernancePolicyResult,
  type GovernanceRequestParams,
  type GovernanceRequestResult,
  type GovernanceResolveParams,
  type GovernanceResolveResult,
  type GovernanceReviewParams,
  type GovernanceReviewResult,
  type GovernanceStartParams,
  type GovernanceStartResult,
  type GovernanceViewParams,
  type GovernanceViewResult,
} from "./types.ts";

export function governanceInvalidParams(method: string, message: string, field?: string): DaemonError {
  return new DaemonError(
    method,
    {
      code: -32602,
      message,
      httpStatus: 400,
      data: { domainCode: "INVALID_PARAMS", ...(field ? { field } : {}) },
    },
    400,
  );
}

export function assertGovernanceDomain(
  method: string,
  value: { rootGraphId?: unknown; branchId?: unknown },
): void {
  if (typeof value.rootGraphId !== "string" || !value.rootGraphId.trim()) {
    throw governanceInvalidParams(method, "rootGraphId 不能为空", "rootGraphId");
  }
  if (typeof value.branchId !== "string" || !value.branchId.trim()) {
    throw governanceInvalidParams(method, "branchId 不能为空", "branchId");
  }
}

export function assertGovernanceKey(method: string, key: unknown): void {
  if (typeof key !== "string" || !key.trim()) {
    throw governanceInvalidParams(method, "idempotencyKey 不能为空", "idempotencyKey");
  }
}

export function assertGovernanceRevision(method: string, value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw governanceInvalidParams(method, `${field} 必须是非负整数`, field);
  }
}

export function assertGovernanceMutation(
  method: string,
  params: { rootGraphId?: unknown; branchId?: unknown; orderId?: unknown; expectedRevision?: unknown; idempotencyKey?: unknown },
): void {
  assertGovernanceDomain(method, params);
  if (typeof params.orderId !== "string" || !params.orderId.trim()) {
    throw governanceInvalidParams(method, "orderId 不能为空", "orderId");
  }
  assertGovernanceRevision(method, params.expectedRevision, "expectedRevision");
  assertGovernanceKey(method, params.idempotencyKey);
}

export function assertGovernanceLimits(method: string, limits: Governance.Limits | undefined): void {
  // 2026-12-14：limits 整体可选；缺省表示不要求预算或硬上限。
  if (limits === undefined) return;
  const fields: Array<keyof Governance.Limits> = [
    "costMicros",
    "maxNodes",
    "maxDepth",
    "parallelism",
    "maxAttempts",
    "maxIdleTurns",
  ];
  for (const field of fields) {
    const value = limits?.[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw governanceInvalidParams(method, `limits.${field} 必须是非负整数`, `limits.${field}`);
    }
  }
}

export function assertGovernanceReviewTarget(method: string, target: Governance.ReviewTarget): void {
  if (!target.reportId.trim()) {
    throw governanceInvalidParams(method, "reportId 不能为空", "reportId");
  }
  if (!Number.isInteger(target.reportSeq) || target.reportSeq < 0) {
    throw governanceInvalidParams(method, "reportSeq 必须是非负整数", "reportSeq");
  }
  if (!Number.isInteger(target.attempt) || target.attempt < 1) {
    throw governanceInvalidParams(method, "attempt 必须是正整数", "attempt");
  }
}

export function assertGovernanceRequestInput(method: string, input: Governance.RequestInput): void {
  if (!input.reason.trim()) {
    throw governanceInvalidParams(method, "申请必须填写原因", "input.reason");
  }
  switch (input.kind) {
    case "budget":
      if (!Number.isInteger(input.additionalMicros) || input.additionalMicros <= 0) {
        throw governanceInvalidParams(
          method,
          "追加额度必须是大于 0 的整数微美元",
          "input.additionalMicros",
        );
      }
      return;
    case "support":
      if (!input.question.trim()) {
        throw governanceInvalidParams(method, "求助必须填写问题", "input.question");
      }
      return;
    case "permission":
      if (!Array.isArray(input.requestedPrefabIds) || input.requestedPrefabIds.length === 0) {
        throw governanceInvalidParams(
          method,
          "至少申请一个能力 ID",
          "input.requestedPrefabIds",
        );
      }
      return;
    case "retire":
    case "share":
      if (!Array.isArray(input.memberRefs) || input.memberRefs.length === 0) {
        throw governanceInvalidParams(method, "至少指定一个成员", "input.memberRefs");
      }
      return;
    case "experience":
      if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length === 0) {
        throw governanceInvalidParams(method, "经验提升必须附带证据", "input.evidenceRefs");
      }
      if (!input.lesson.trim()) {
        throw governanceInvalidParams(method, "经验提升必须填写经验内容", "input.lesson");
      }
      return;
    default:
      throw governanceInvalidParams(
        method,
        `不支持的申请类型：${String((input as { kind?: unknown }).kind)}`,
        "input.kind",
      );
  }
}

export function assertGovernancePolicy(
  method: string,
  policy: Omit<Governance.Policy, "revision">,
): void {
  if (!Array.isArray(policy.allowedPrefabIds)) {
    throw governanceInvalidParams(method, "allowedPrefabIds 必须是数组", "policy.allowedPrefabIds");
  }
  for (const prefabId of policy.allowedPrefabIds) {
    if (typeof prefabId !== "string" || !prefabId.trim()) {
      throw governanceInvalidParams(method, "allowedPrefabIds 不能包含空值", "policy.allowedPrefabIds");
    }
  }
  for (const field of ["allowCreation", "allowDelegation", "humanFinalReview"] as const) {
    if (typeof policy[field] !== "boolean") {
      throw governanceInvalidParams(method, `policy.${field} 必须是布尔值`, `policy.${field}`);
    }
  }
}

interface GovernanceMethodSource {
  governanceStart?: (params: GovernanceStartParams) => Promise<GovernanceStartResult>;
  governanceView?: (params: GovernanceViewParams) => Promise<GovernanceViewResult>;
  governanceControl?: (params: GovernanceControlParams) => Promise<GovernanceControlResult>;
  governanceReview?: (params: GovernanceReviewParams) => Promise<GovernanceReviewResult>;
  governanceRequest?: (params: GovernanceRequestParams) => Promise<GovernanceRequestResult>;
  governanceResolve?: (params: GovernanceResolveParams) => Promise<GovernanceResolveResult>;
  governancePolicy?: (params: GovernancePolicyParams) => Promise<GovernancePolicyResult>;
  governanceAction?: (params: GovernanceActionParams) => Promise<GovernanceActionResult>;
}

/**
 * 面板适配器：live DaemonClient / 实现了类型化方法的 DemoDaemon 优先直连；
 * 老实现只有 `rpc` 时自动退回字符串方法名，保证旧端仍可工作（缺方法由上层降级）。
 */
export function governanceApiFromTransport(
  transport: Pick<DaemonTransport, "rpc">,
): GovernanceApi {
  const source = transport as GovernanceMethodSource;
  return {
    start: (params) =>
      source.governanceStart
        ? source.governanceStart(params)
        : transport.rpc<GovernanceStartResult>("governance.start", params),
    view: (params) =>
      source.governanceView
        ? source.governanceView(params)
        : transport.rpc<GovernanceViewResult>("governance.view", params),
    control: (params) =>
      source.governanceControl
        ? source.governanceControl(params)
        : transport.rpc<GovernanceControlResult>("governance.control", params),
    review: (params) =>
      source.governanceReview
        ? source.governanceReview(params)
        : transport.rpc<GovernanceReviewResult>("governance.review", params),
    request: (params) =>
      source.governanceRequest
        ? source.governanceRequest(params)
        : transport.rpc<GovernanceRequestResult>("governance.request", params),
    resolve: (params) =>
      source.governanceResolve
        ? source.governanceResolve(params)
        : transport.rpc<GovernanceResolveResult>("governance.resolve", params),
    policy: (params) =>
      source.governancePolicy
        ? source.governancePolicy(params)
        : transport.rpc<GovernancePolicyResult>("governance.policy", params),
    action: (params) =>
      source.governanceAction
        ? source.governanceAction(params)
        : transport.rpc<GovernanceActionResult>("governance.action", params),
  };
}
