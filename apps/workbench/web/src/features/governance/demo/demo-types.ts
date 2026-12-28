import type { Governance } from "@calcite/contract";
import {
  GOVERNANCE_PAGE_DEFAULT,
  GOVERNANCE_PAGE_MAX,
} from "../../../lib/governance-view.ts";

export interface DemoGovernanceContext {
  listGraphIds(): string[];
  listBranchIds(graphId: string): string[];
  activeBranchId(graphId: string): string;
  nodeUids(graphId: string): string[];
  makeError(
    code: number,
    message: string,
    httpStatus: number,
    domainCode?: string,
    data?: Record<string, unknown>,
  ): Error;
}

export interface DemoOrderBundle {
  domain: Governance.Domain;
  order: Governance.Order;
  goals: Governance.Goal[];
  steps: Governance.Step[];
  report?: Governance.Report;
}

export const M1_REQUEST_KINDS: ReadonlySet<string> = new Set(["budget", "support", "permission"]);

/**
 * 无预算开单的演示兼容上限：金额为 0，结构上限交给宿主容量。
 * Demo 不再为这类订单创建预算账户，用于覆盖“无账本视图”。
 */
export const OPEN_LIMITS: Governance.Limits = {
  costMicros: 0,
  maxNodes: Number.MAX_SAFE_INTEGER,
  maxDepth: Number.MAX_SAFE_INTEGER,
  parallelism: Number.MAX_SAFE_INTEGER,
  maxAttempts: Number.MAX_SAFE_INTEGER,
  maxIdleTurns: Number.MAX_SAFE_INTEGER,
};

export const STATUS_ORDER: Record<Governance.Order["status"], number> = {
  issued: 0,
  running: 1,
  awaiting_review: 2,
  accepted: 3,
  cancelled: 4,
  superseded: 5,
};

export function requireString(value: unknown, field: string, ctx: DemoGovernanceContext): string {
  if (typeof value !== "string" || !value.trim()) {
    throw ctx.makeError(-32602, `${field} 不能为空`, 400, "INVALID_PARAMS", { field });
  }
  return value.trim();
}

export function requireInteger(value: unknown, field: string, ctx: DemoGovernanceContext): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw ctx.makeError(-32602, `${field} 必须是非负整数`, 400, "INVALID_PARAMS", { field });
  }
  return value;
}

export function pickNode(uids: readonly string[], preferred: readonly string[]): string {
  for (const candidate of preferred) {
    if (uids.includes(candidate)) return candidate;
  }
  return uids[0] ?? preferred[0] ?? "n_root";
}

export function cloneValue<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

export function assistantEndpoint(domain: Governance.Domain, threadId: string): Governance.Endpoint {
  return { ...domain, kind: "assistant", threadId };
}

export function commanderEndpoint(domain: Governance.Domain, nodeUid: string): Governance.Endpoint {
  return {
    ...domain,
    chamberPath: [],
    nodeUid,
    kind: "commander",
    incarnation: `inc-${nodeUid}-1`,
  };
}

export function workerEndpoint(
  domain: Governance.Domain,
  nodeUid: string,
): Governance.NodeKey & { kind: "worker"; incarnation: string } {
  return {
    ...domain,
    chamberPath: [],
    nodeUid,
    kind: "worker",
    incarnation: `inc-${nodeUid}-1`,
  };
}

export function validateDemoViewLimit(raw: unknown, ctx: DemoGovernanceContext): number {
  if (raw === undefined) return GOVERNANCE_PAGE_DEFAULT;
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > GOVERNANCE_PAGE_MAX
  ) {
    throw ctx.makeError(
      -32602,
      `limit 必须是 1–${GOVERNANCE_PAGE_MAX} 的整数（缺省 ${GOVERNANCE_PAGE_DEFAULT}）`,
      400,
      "INVALID_PARAMS",
      { field: "limit" },
    );
  }
  return raw;
}

export function readDemoLimits(raw: unknown, ctx: DemoGovernanceContext): Governance.Limits | null {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== "object") {
    throw ctx.makeError(-32602, "limits 不能为空", 400, "INVALID_PARAMS", { field: "limits" });
  }
  const record = raw as Record<string, unknown>;
  const fields: Array<keyof Governance.Limits> = [
    "costMicros",
    "maxNodes",
    "maxDepth",
    "parallelism",
    "maxAttempts",
    "maxIdleTurns",
  ];
  const limits = {} as Governance.Limits;
  for (const field of fields) {
    const value = record[field];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw ctx.makeError(-32602, `limits.${field} 必须是非负整数`, 400, "INVALID_PARAMS", {
        field: `limits.${field}`,
      });
    }
    limits[field] = value;
  }
  return limits;
}

export function requireDemoPolicyInput(
  raw: unknown,
  ctx: DemoGovernanceContext,
): Omit<Governance.Policy, "revision"> {
  if (!raw || typeof raw !== "object") {
    throw ctx.makeError(-32602, "policy 不能为空", 400, "INVALID_PARAMS", { field: "policy" });
  }
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.allowedPrefabIds)) {
    throw ctx.makeError(-32602, "allowedPrefabIds 必须是数组", 400, "INVALID_PARAMS", {
      field: "policy.allowedPrefabIds",
    });
  }
  const allowedPrefabIds = record.allowedPrefabIds.map((prefabId) => {
    if (typeof prefabId !== "string" || !prefabId.trim()) {
      throw ctx.makeError(-32602, "allowedPrefabIds 不能包含空值", 400, "INVALID_PARAMS", {
        field: "policy.allowedPrefabIds",
      });
    }
    return prefabId.trim();
  });
  for (const field of ["allowCreation", "allowDelegation", "humanFinalReview"] as const) {
    if (typeof record[field] !== "boolean") {
      throw ctx.makeError(-32602, `policy.${field} 必须是布尔值`, 400, "INVALID_PARAMS", {
        field: `policy.${field}`,
      });
    }
  }
  return {
    allowedPrefabIds,
    allowCreation: record.allowCreation as boolean,
    allowDelegation: record.allowDelegation as boolean,
    humanFinalReview: record.humanFinalReview as boolean,
  };
}
