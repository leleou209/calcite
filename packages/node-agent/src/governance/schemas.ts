/**
 * G16 · Pi 指挥官治理工具 TypeBox Schema 定义（扁平低膨胀 Schema + 7 分支强类型批派联合 + 运行时严格校验）。
 */
import { Type, type TSchema } from "typebox";

/** Compact JSON Schema string enum (avoids verbose TypeBox `anyOf:[{const:...}]` bloat). */
function stringEnum<T extends readonly [string, ...string[]]>(values: T): TSchema {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values] });
}

export const referencesSchema = Type.Optional(Type.Array(Type.Object({
  source: stringEnum(["resource", "vault", "work"] as const),
  ref: Type.String(),
  revision: Type.Optional(Type.Integer({ minimum: 1 })),
  purpose: Type.Optional(Type.String()),
}, { additionalProperties: false })));

export const referenceHint =
  "Pass references for workspace/mount:// text (resource), doc path/fileId:///cabinetId:// (vault), or accepted run/report ID (work); omit to inherit, [] sends none. ";

export const planSchema = Type.Object(
  {
    handoff: Type.Optional(Type.Object({
      strategy: Type.Optional(Type.String()),
      decision: Type.Optional(Type.String()),
      next: Type.Optional(Type.String()),
    }, { additionalProperties: false, minProperties: 1 })),
    goals: Type.Optional(Type.Array(
      Type.Object({ id: Type.String(), title: Type.String() }, { additionalProperties: false }),
    )),
    steps: Type.Optional(Type.Array(
      Type.Object(
        {
          id: Type.String(),
          goalId: Type.String(),
          needs: Type.Optional(Type.Array(Type.String())),
          expected: Type.String(),
          assigneeRef: Type.String(),
        },
        { additionalProperties: false },
      ),
    )),
  },
  { additionalProperties: false },
);

export const intentSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("create"),
      ref: Type.String(),
      prefabId: Type.String(),
      purpose: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("wire"),
      from: Type.String(),
      outPort: Type.String(),
      to: Type.String(),
      inPort: Type.String(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("configure"),
      ref: Type.String(),
      inputBindings: Type.Record(Type.String(), Type.String()),
    },
    { additionalProperties: false },
  ),
]);

export const organizeScopeSchema = Type.Object(
  { intents: Type.Array(intentSchema, { minItems: 1 }) },
  { additionalProperties: false },
);

export const limitsSchema = Type.Object(
  {
    costMicros: Type.Optional(Type.Integer({ minimum: 0 })),
    maxCostMicros: Type.Optional(Type.Integer({ minimum: 0 })),
    maxNodes: Type.Optional(Type.Integer({ minimum: 0 })),
    maxDepth: Type.Optional(Type.Integer({ minimum: 1 })),
    parallelism: Type.Optional(Type.Integer({ minimum: 1 })),
    maxAttempts: Type.Optional(Type.Integer({ minimum: 1 })),
    maxIdleTurns: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);

export const issueOrderSchema = Type.Object(
  {
    stepId: Type.String(),
    objective: Type.String(),
    criteria: Type.Array(
      Type.Object({ id: Type.String(), text: Type.String() }, { additionalProperties: false }),
    ),
    references: referencesSchema,
    limits: Type.Optional(limitsSchema),
  },
  { additionalProperties: false },
);

export const ephemeralStepSchema = Type.Object(
  {
    prefabId: Type.String(),
    label: Type.String(),
    model: Type.Optional(Type.String()),
    provider: Type.Optional(Type.String()),
    ownedPaths: Type.Optional(Type.Array(Type.String())),
    workerId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const temporaryTuningSchema = Type.Object({
  persona: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  provider: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(stringEnum(["off", "low", "medium", "high"] as const)),
  maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false, minProperties: 1 });

export const runStepTargetSchema = Type.Object(
  {
    mode: Type.Optional(stringEnum(["run_single_node", "run_to_node"] as const)),
    memberRef: Type.Optional(Type.String()),
    ephemeral: Type.Optional(ephemeralStepSchema),
    references: referencesSchema,
    temporary: Type.Optional(temporaryTuningSchema),
    guidance: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const runStepSchema = Type.Object(
  {
    stepId: Type.String(),
    target: runStepTargetSchema,
  },
  { additionalProperties: false },
);

export const escalationLinkSchema = Type.Optional(Type.Object({
  orderId: Type.String(),
  threadId: Type.Optional(Type.String()),
  reportId: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
}, { additionalProperties: false }));

/** Flattened decision schema (branch constraints strictly enforced by `validators.ts`). */
export const decisionSchema = Type.Object(
  {
    kind: stringEnum([
      "accept",
      "supplement",
      "rework",
      "acknowledge",
      "approve",
      "revise",
      "answer",
      "hold_escalated",
    ] as const),
    reason: Type.Optional(Type.String()),
    criterionIds: Type.Optional(Type.Array(Type.String())),
    references: referencesSchema,
    nextGuidance: Type.Optional(Type.String()),
    escalate: Type.Optional(Type.Object({
      kind: Type.Optional(stringEnum(["proposal", "help"] as const)),
      summary: Type.String(),
      references: referencesSchema,
    }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);

export const reviewTargetSchema = Type.Object(
  {
    orderId: Type.String(),
    reportId: Type.String(),
    attempt: Type.Optional(Type.Integer({ minimum: 1 })),
    reportSeq: Type.Optional(Type.Integer({ minimum: 1 })),
    expectedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);

/** Flattened review schema: pass `{ target, decision }` or flat `{ orderId, reportId, decision }`. */
export const reviewArgsSchema = Type.Object(
  {
    target: Type.Optional(reviewTargetSchema),
    orderId: Type.Optional(Type.String()),
    reportId: Type.Optional(Type.String()),
    decision: decisionSchema,
  },
  { additionalProperties: false },
);

export const reviewStepSchema = Type.Object(
  {
    stepId: Type.String(),
    runId: Type.String(),
    decision: decisionSchema,
  },
  { additionalProperties: false },
);

/** Flattened support/budget/permission request schema (branch constraints strictly enforced by `validators.ts`). */
export const requestSupportSchema = Type.Object(
  {
    kind: stringEnum(["budget", "support", "permission"] as const),
    reason: Type.String(),
    stepId: Type.Optional(Type.String()),
    additionalMicros: Type.Optional(Type.Integer({ minimum: 1 })),
    question: Type.Optional(Type.String()),
    references: referencesSchema,
    threadId: Type.Optional(Type.String()),
    escalatedFrom: escalationLinkSchema,
    options: Type.Optional(Type.Array(Type.String())),
    recommendation: Type.Optional(Type.String()),
    requestedPrefabIds: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

export const reportSchema = Type.Object(
  {
    kind: Type.Optional(stringEnum(["progress", "proposal", "help", "milestone", "final"] as const)),
    final: Type.Optional(Type.Boolean()),
    summary: Type.String(),
    proofs: Type.Optional(Type.Array(
      Type.Object({ criterionId: Type.String(), ref: Type.String() }, { additionalProperties: false }),
    )),
    threadId: Type.Optional(Type.String()),
    inReplyTo: Type.Optional(Type.String()),
    stepId: Type.Optional(Type.String()),
    references: referencesSchema,
    escalatedFrom: escalationLinkSchema,
  },
  { additionalProperties: false },
);

export const resolveSchema = Type.Object(
  {
    requestId: Type.String(),
    expectedRequestRevision: Type.Optional(Type.Integer({ minimum: 1 })),
    digest: Type.Optional(Type.String()),
    outcome: stringEnum(["approve", "reject", "answer"] as const),
    reason: Type.String(),
    references: referencesSchema,
    nextGuidance: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const boardPostSchema = Type.Object(
  {
    body: Type.String(),
    kind: Type.Optional(stringEnum(["brief", "update", "handoff", "steer", "question", "verdict"] as const)),
    mentions: Type.Optional(Type.Array(Type.String())),
    attachments: Type.Optional(Type.Array(
      Type.Object({
        kind: stringEnum(["file", "diff", "selection", "run", "proof"] as const),
        ref: Type.String(),
        label: Type.Optional(Type.String()),
      }, { additionalProperties: false }),
    )),
  },
  { additionalProperties: false },
);

const batchObj = Type.Object({});
const batchObjList = Type.Array(batchObj);

/**
 * Compact 7-variant typed discriminated union for `governance_dispatch_batch`:
 * keeps closed typed top-level `args` per action family (zero `Record<string, unknown>`)
 * without re-inlining full nested sub-schemas already declared on the standalone tools.
 * Full recursive runtime validation is enforced by `batch.ts` + `validators.ts`.
 */
export const commanderBatchActionSchema = Type.Union([
  Type.Object(
    {
      action: stringEnum(["organizeScope", "organize"] as const),
      args: Type.Object({ intents: Type.Array(batchObj, { minItems: 1 }) }, { additionalProperties: false }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: stringEnum(["updatePlan", "plan"] as const),
      args: Type.Object(
        {
          handoff: Type.Optional(batchObj),
          goals: Type.Optional(batchObjList),
          steps: Type.Optional(batchObjList),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: stringEnum(["issueOrder", "delegate"] as const),
      args: Type.Object(
        {
          stepId: Type.String(),
          objective: Type.String(),
          criteria: batchObjList,
          references: Type.Optional(batchObjList),
          limits: Type.Optional(batchObj),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("runStep"),
      args: Type.Object({ stepId: Type.String(), target: batchObj }, { additionalProperties: false }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal("reviewStep"),
      args: Type.Object(
        { stepId: Type.String(), runId: Type.String(), decision: batchObj },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: stringEnum(["review", "sign"] as const),
      args: Type.Object(
        {
          target: Type.Optional(batchObj),
          orderId: Type.Optional(Type.String()),
          reportId: Type.Optional(Type.String()),
          decision: batchObj,
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: stringEnum(["resolveRequest", "decide"] as const),
      args: Type.Object(
        {
          requestId: Type.String(),
          expectedRequestRevision: Type.Optional(Type.Integer({ minimum: 1 })),
          digest: Type.Optional(Type.String()),
          outcome: stringEnum(["approve", "reject", "answer"] as const),
          reason: Type.String(),
          references: Type.Optional(batchObjList),
          nextGuidance: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
]);
