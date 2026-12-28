/**
 * @calcite/rpc v2 —— 共享参数契约与端口守卫辅助。
 */
import {
  RpcNotConfiguredError,
  type RpcV2FieldSchema,
  type RpcV2ParamSchema,
} from "../protocol-v2.ts";

export function need<T>(domain: string, port: T | undefined): T {
  if (port === undefined) throw new RpcNotConfiguredError(domain);
  return port;
}

export const S = {
  graphId: { type: "string" },
  runId: { type: "string" },
  branchId: { type: "string" },
  nodeUid: { type: "string" },
  prefabId: { type: "string" },
  path: { type: "string" },
  key: { type: "string" },
  ops: { type: "array", optional: true },
  prompt: { type: "string" },
  name: { type: "string" },
  newName: { type: "string" },
  baseVersion: { type: "number" },
  idempotencyKey: { type: "string" },
  afterSeq: { type: "number", optional: true },
  limit: { type: "number", optional: true },
  entry: { type: "number", optional: true },
  profileTag: { type: "string", optional: true },
  graph: { type: "object" },
  template: { type: "string", optional: true },
} satisfies Record<string, RpcV2ParamSchema[string]>;

/** 治理域参数契约（G18）。嵌套对象与数组在此拦形状，语义校验在 governance-rpc.ts。 */
export const GOV_DOMAIN: RpcV2ParamSchema = {
  rootGraphId: { type: "string" },
  branchId: { type: "string" },
};

export const GOV_MUTATION: RpcV2ParamSchema = {
  ...GOV_DOMAIN,
  orderId: { type: "string" },
  expectedRevision: { type: "number" },
  idempotencyKey: { type: "string" },
};

export const GOV_CRITERIA: RpcV2FieldSchema = {
  type: "array",
  item: { type: "object", fields: { id: { type: "string" }, text: { type: "string" } } },
};

export const GOV_LIMITS: RpcV2FieldSchema = {
  type: "object",
  fields: {
    costMicros: { type: "number", optional: true },
    maxNodes: { type: "number", optional: true },
    maxDepth: { type: "number", optional: true },
    parallelism: { type: "number", optional: true },
    maxAttempts: { type: "number", optional: true },
    maxIdleTurns: { type: "number", optional: true },
  },
};

export const GOV_POLICY: RpcV2FieldSchema = {
  type: "object",
  fields: {
    allowedPrefabIds: { type: "array" },
    allowCreation: { type: "boolean" },
    allowDelegation: { type: "boolean" },
    humanFinalReview: { type: "boolean" },
  },
};

export const GOV_DECISION: RpcV2FieldSchema = {
  type: "object",
  fields: {
    kind: { type: "string" },
    reason: { type: "string", optional: true },
    criterionIds: { type: "array", optional: true },
  },
};
