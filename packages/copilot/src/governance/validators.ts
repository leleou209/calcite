/**
 * @calcite/copilot —— 治理工具参数白名单校验与 TypeBox Schema（含强类型批派辨识联合 Schema）。
 */
import { Type } from "typebox";
import {
  NON_FINAL_DECISION_KINDS,
  parseTaskReferences,
  type Governance as G,
} from "@calcite/contract";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function fail(message: string): never {
  throw new Error(message);
}

/**
 * 只允许声明字段；任何 actor/orderId/attempt/lease/threadId 等夹带都会被拒绝。
 * DeepSeek 等模型常对省略的可选字段输出 `null`：仅对 `optional` 中的键把 `null` 归范为省略（`undefined`），
 * 绝不放宽 `required` 必填检查或未知/身份字段阻断。
 */
export function exact(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
  label = "参数",
): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label}必须是对象`);
  const requiredSet = new Set<string>(required);
  const optionalSet = new Set<string>(optional);
  const extra = Object.keys(value).filter((key) => !requiredSet.has(key) && !optionalSet.has(key));
  if (extra.length > 0) {
    fail(`${label}包含未允许的字段：${extra.join("、")}；请删除这些字段后重新提交（身份与版本字段由宿主注入）`);
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (optionalSet.has(key) && entry === null) continue;
    normalized[key] = entry;
  }
  for (const key of required) {
    if (!Object.hasOwn(normalized, key) || normalized[key] === undefined) {
      fail(`${label}缺少字段：${key}；请补齐后重新提交`);
    }
  }
  return normalized;
}

export function asArray(value: unknown, label: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) fail(`${label}必须是数组`);
  if (value.length < min) fail(`${label}至少需要 ${min} 项；请提交非空批次，不能提交空数组`);
  if (value.length > max) fail(`${label}最多允许 ${max} 项；请拆成更小的批次`);
  return value;
}

export function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== "string") fail(`${label}必须是字符串；请提交文本值`);
  const trimmed = value.trim();
  if (!trimmed) fail(`${label}不能为空；请填写具体内容`);
  if (trimmed.length > max) fail(`${label}过长；请缩短到 ${max} 字符以内`);
  return trimmed;
}

/** 标识符：非空、无空白、长度受限。 */
export function token(value: unknown, label: string, max = 256): string {
  if (typeof value !== "string") fail(`${label}必须是字符串；请提交文本标识`);
  const trimmed = value.trim();
  if (!trimmed) fail(`${label}不能为空；请填写具体标识`);
  if (trimmed.length > max) fail(`${label}过长；请缩短到 ${max} 字符以内`);
  if (/\s/.test(trimmed)) fail(`${label}不能包含空白；请改用不含空白的短标识`);
  return trimmed;
}

export function integer(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) fail(`${label}必须是整数`);
  if (value < min || value > max) fail(`${label}超出允许范围 ${min}..${max}`);
  return value;
}

export function bool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") fail(`${label}必须是布尔值`);
  return value;
}

export function parseCriteria(value: unknown, label = "criteria"): G.Order["criteria"] {
  const list = asArray(value, label, 1, 32);
  const seen = new Set<string>();
  return list.map((item, index) => {
    const row = exact(item, ["id", "text"], [], `${label}[${index}]`);
    const id = token(row.id, `${label}[${index}].id`, 128);
    if (seen.has(id)) fail(`${label} 的 id 重复：${id}`);
    seen.add(id);
    return { id, text: text(row.text, `${label}[${index}].text`, 240) };
  });
}

export function parseLimits(value: unknown, label = "limits"): Partial<G.Limits> & { maxCostMicros?: number } {
  const row = exact(
    value,
    [],
    ["costMicros", "maxCostMicros", "maxNodes", "maxDepth", "parallelism", "maxAttempts", "maxIdleTurns"],
    label,
  );
  const limits: Partial<G.Limits> & { maxCostMicros?: number } = {};
  if (row.costMicros !== undefined) {
    limits.costMicros = integer(row.costMicros, `${label}.costMicros`, 0, 1_000_000_000_000);
  }
  if (row.maxCostMicros !== undefined) {
    limits.maxCostMicros = integer(row.maxCostMicros, `${label}.maxCostMicros`, 0, 1_000_000_000_000);
  }
  if (row.maxNodes !== undefined) {
    limits.maxNodes = integer(row.maxNodes, `${label}.maxNodes`, 0, 1000);
  }
  if (row.maxDepth !== undefined) {
    limits.maxDepth = integer(row.maxDepth, `${label}.maxDepth`, 1, 16);
  }
  if (row.parallelism !== undefined) {
    limits.parallelism = integer(row.parallelism, `${label}.parallelism`, 1, 64);
  }
  if (row.maxAttempts !== undefined) {
    limits.maxAttempts = integer(row.maxAttempts, `${label}.maxAttempts`, 1, 20);
  }
  if (row.maxIdleTurns !== undefined) {
    limits.maxIdleTurns = integer(row.maxIdleTurns, `${label}.maxIdleTurns`, 1, 1000);
  }
  return limits;
}

export function parsePolicy(value: unknown): Omit<G.Policy, "revision"> {
  const row = exact(
    value,
    ["allowedPrefabIds", "allowCreation", "allowDelegation", "humanFinalReview"],
    [],
    "policy",
  );
  const ids = asArray(row.allowedPrefabIds, "policy.allowedPrefabIds", 0, 128).map((item, index) =>
    token(item, `policy.allowedPrefabIds[${index}]`, 200),
  );
  if (new Set(ids).size !== ids.length) fail("policy.allowedPrefabIds 不能重复");
  return {
    allowedPrefabIds: ids,
    allowCreation: bool(row.allowCreation, "policy.allowCreation"),
    allowDelegation: bool(row.allowDelegation, "policy.allowDelegation"),
    humanFinalReview: bool(row.humanFinalReview, "policy.humanFinalReview"),
  };
}

export function parseEphemeralSpec(value: unknown, label = "target.ephemeral"): G.EphemeralStepSpec {
  const row = exact(value, ["prefabId", "label"], ["model", "provider", "ownedPaths", "workerId"], label);
  const prefabId = token(row.prefabId, `${label}.prefabId`, 200);
  const workerLabel = text(row.label, `${label}.label`, 128);
  const model = row.model === undefined ? undefined : text(row.model, `${label}.model`, 200);
  const provider = row.provider === undefined ? undefined : text(row.provider, `${label}.provider`, 128);
  if (provider && !model) fail(`${label} 指定 provider 时必须同时指定 model`);
  const workerId = row.workerId === undefined ? undefined : token(row.workerId, `${label}.workerId`, 128);
  let ownedPaths: string[] | undefined;
  if (row.ownedPaths !== undefined) {
    const rawPaths = asArray(row.ownedPaths, `${label}.ownedPaths`, 0, 128);
    const seen = new Set<string>();
    ownedPaths = [];
    for (let i = 0; i < rawPaths.length; i += 1) {
      const p = text(rawPaths[i], `${label}.ownedPaths[${i}]`, 512);
      if (!seen.has(p)) {
        seen.add(p);
        ownedPaths.push(p);
      }
    }
  }
  return {
    prefabId,
    label: workerLabel,
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(ownedPaths !== undefined ? { ownedPaths } : {}),
    ...(workerId !== undefined ? { workerId } : {}),
  };
}

export function parseDecision(value: unknown): G.Decision {
  const row = exact(
    value,
    ["kind"],
    ["reason", "criterionIds", "references", "nextGuidance", "escalate"],
    "decision",
  );
  if (row.kind === "accept") {
    const allowed = new Set(["kind", "reason", "references"]);
    const extra = Object.keys(row).filter((k) => !allowed.has(k) && row[k] !== undefined);
    if (extra.length > 0) fail("accept 决定不接受额外字段");
    return {
      kind: "accept",
      ...(row.reason !== undefined ? { reason: text(row.reason, "decision.reason", 2000) } : {}),
      ...(row.references !== undefined ? { references: parseTaskReferences(row.references) } : {}),
    };
  }
  if (row.kind === "supplement" || row.kind === "rework") {
    const allowed = new Set(["kind", "reason", "criterionIds", "references"]);
    const extra = Object.keys(row).filter((k) => !allowed.has(k) && row[k] !== undefined);
    if (extra.length > 0) fail(`${row.kind} 决定包含未允许字段：${extra.join("、")}`);
    const reason = text(row.reason, "decision.reason", 2000);
    const ids = asArray(row.criterionIds, "decision.criterionIds", 1, 32).map((item, index) =>
      token(item, `decision.criterionIds[${index}]`, 128),
    );
    if (new Set(ids).size !== ids.length) fail("decision.criterionIds 不能重复");
    return {
      kind: row.kind,
      reason,
      criterionIds: ids,
      ...(row.references !== undefined ? { references: parseTaskReferences(row.references) } : {}),
    };
  }
  if (typeof row.kind === "string" && NON_FINAL_DECISION_KINDS.includes(row.kind as G.NonFinalDecisionKind)) {
    const allowed = new Set(["kind", "reason", "references", "nextGuidance", ...(row.kind === "hold_escalated" ? ["escalate"] : [])]);
    const extra = Object.keys(row).filter((k) => !allowed.has(k) && row[k] !== undefined);
    if (extra.length > 0) fail(`${row.kind} 决定包含未允许字段：${extra.join("、")}`);
    const reason = text(row.reason, "decision.reason", 2000);
    let escalate: { kind?: "proposal" | "help"; summary: string; references?: G.TaskReference[] } | undefined;
    if (row.kind === "hold_escalated" && row.escalate !== undefined) {
      const esc = exact(row.escalate, ["summary"], ["kind", "references"], "decision.escalate");
      if (esc.kind !== undefined && esc.kind !== "proposal" && esc.kind !== "help") {
        fail("decision.escalate.kind 只允许 proposal / help");
      }
      escalate = {
        ...(esc.kind ? { kind: esc.kind as "proposal" | "help" } : {}),
        summary: text(esc.summary, "decision.escalate.summary", 2000),
        ...(esc.references !== undefined ? { references: parseTaskReferences(esc.references) } : {}),
      };
    }
    return {
      kind: row.kind as G.NonFinalDecisionKind,
      reason,
      ...(row.references !== undefined ? { references: parseTaskReferences(row.references) } : {}),
      ...(row.nextGuidance !== undefined ? { nextGuidance: text(row.nextGuidance, "decision.nextGuidance", 1000) } : {}),
      ...(escalate ? { escalate } : {}),
    };
  }
  fail("不支持的决定类型");
}

export function parseProofs(value: unknown, min = 0): G.ReportInput["proofs"] {
  const list = asArray(value, "proofs", min, 32);
  return list.map((item, index) => {
    const row = exact(item, ["criterionId", "ref"], [], `proofs[${index}]`);
    return {
      criterionId: token(row.criterionId, `proofs[${index}].criterionId`, 128),
      ref: token(row.ref, `proofs[${index}].ref`, 256),
    };
  });
}

/**
 * 组织意图严格白名单：只接受受限意图，绝不接受模型拼装的 GraphOp / ScopeBatch。
 * 最终授权与展开仍由 host 的 scope kernel 完成。
 */
export function parseIntents(value: unknown): G.Intent[] {
  const list = asArray(value, "intents", 1, 32);
  const refs = new Set<string>();
  return list.map((item, index) => {
    const label = `intents[${index}]`;
    if (!isRecord(item)) fail(`${label}必须是对象；请按 create / wire / configure 的字段集提交`);
    if (item.kind === "create") {
      const row = exact(item, ["kind", "ref", "prefabId", "purpose"], [], label);
      const ref = token(row.ref, `${label}.ref`, 128);
      if (refs.has(ref)) fail(`${label}.ref 重复：${ref}；请为每个新节点使用唯一临时名`);
      refs.add(ref);
      return {
        kind: "create",
        ref,
        prefabId: token(row.prefabId, `${label}.prefabId`, 200),
        purpose: text(row.purpose, `${label}.purpose`, 240),
      };
    }
    if (item.kind === "wire") {
      const row = exact(item, ["kind", "from", "outPort", "to", "inPort"], [], label);
      return {
        kind: "wire",
        from: token(row.from, `${label}.from`, 128),
        outPort: token(row.outPort, `${label}.outPort`, 200),
        to: token(row.to, `${label}.to`, 128),
        inPort: token(row.inPort, `${label}.inPort`, 200),
      };
    }
    if (item.kind === "configure") {
      const row = exact(item, ["kind", "ref", "inputBindings"], [], label);
      const bindings = exact(
        row.inputBindings,
        [],
        Object.keys(isRecord(row.inputBindings) ? row.inputBindings : {}),
        `${label}.inputBindings`,
      );
      const inputBindings: Record<string, string> = {};
      for (const [key, raw] of Object.entries(bindings)) {
        inputBindings[token(key, `${label}.inputBindings key`, 200)] =
          text(raw, `${label}.inputBindings.${key}`, 4000);
      }
      return { kind: "configure", ref: token(row.ref, `${label}.ref`, 128), inputBindings };
    }
    fail(`${label}.kind 不受支持（只允许 create / wire / configure）；请按对应字段集重新提交`);
  });
}

// ── Shared TypeBox Schemas ──

/** 与指挥官端 `packages/node-agent/src/governance/schemas.ts` 保持逐字段一致。 */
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

export const organizeParameters = Type.Object(
  { intents: Type.Array(intentSchema, { minItems: 1 }) },
  { additionalProperties: false },
);

/** 默认无预算路径：limits 可整体省略或只给部分字段；宿主补结构上限，cost 缺省 0。 */
export const optionalLimitsSchema = Type.Object(
  {
    costMicros: Type.Optional(Type.Number({ minimum: 0 })),
    maxCostMicros: Type.Optional(Type.Number({ minimum: 0 })),
    maxNodes: Type.Optional(Type.Number({ minimum: 0 })),
    maxDepth: Type.Optional(Type.Number({ minimum: 1 })),
    parallelism: Type.Optional(Type.Number({ minimum: 1 })),
    maxAttempts: Type.Optional(Type.Number({ minimum: 1 })),
    maxIdleTurns: Type.Optional(Type.Number({ minimum: 1 })),
  },
  {
    additionalProperties: false,
    description:
      "可整体省略，或只给部分字段。默认无预算路径 cost=0、结构上限由宿主补齐；只有旧协议订单才需要显式金额。",
  },
);

/** governance_start 的 policy 参数说明：逐字段解释，避免模型把扩散策略自锁死。 */
export const startPolicySchema = Type.Object(
  {
    allowedPrefabIds: Type.Array(Type.String(), {
      description:
        "可创建的预制件白名单。要扩散组织必须包含 builtin:commander（顶层指挥官），" +
        "并至少包含一种 worker 预制件（如 builtin:reader / builtin:engineer）。",
    }),
    allowCreation: Type.Boolean({
      description:
        "是否允许创建组织节点。开根单后要扩散/委派时必须为 true；false 会锁死后续 governance_organize。",
    }),
    allowDelegation: Type.Boolean({
      description: "是否允许把计划步骤委派给下级指挥官。需要下级执行时应为 true。",
    }),
    humanFinalReview: Type.Boolean({
      description: "最终交付是否必须由用户签收；true 表示助手不能自我签收根报告。",
    }),
  },
  {
    additionalProperties: false,
    description:
      "治理策略。省略时使用产品默认策略：" +
      '{"allowedPrefabIds":["builtin:commander","builtin:engineer","builtin:reader"],"allowCreation":true,' +
      '"allowDelegation":true,"humanFinalReview":true}（允许扩散，但不预填组织计划、节点名单或下级数量）。',
    default: {
      allowedPrefabIds: ["builtin:commander", "builtin:engineer", "builtin:reader"],
      allowCreation: true,
      allowDelegation: true,
      humanFinalReview: true,
    },
  },
);

/** 紧凑版 limits schema（用于 delegate 与 batch，避免重复大段中文说明）。 */
export const compactLimitsSchema = Type.Object({
  costMicros: Type.Optional(Type.Number()),
  maxCostMicros: Type.Optional(Type.Number()),
  maxNodes: Type.Optional(Type.Number()),
  maxDepth: Type.Optional(Type.Number()),
  parallelism: Type.Optional(Type.Number()),
  maxAttempts: Type.Optional(Type.Number()),
  maxIdleTurns: Type.Optional(Type.Number()),
});

export const referencesSchema = Type.Optional(Type.Array(Type.Object({
  source: Type.Enum(["resource", "vault", "work"]),
  ref: Type.String(),
  revision: Type.Optional(Type.Integer()),
  purpose: Type.Optional(Type.String()),
})));

const compactRefsSchema = Type.Optional(Type.Array(Type.Object({
  source: Type.Enum(["resource", "vault", "work"]),
  ref: Type.String(),
})));

export const escalationLinkSchema = Type.Optional(Type.Object({
  orderId: Type.String(),
  threadId: Type.Optional(Type.String()),
  reportId: Type.Optional(Type.String()),
  requestId: Type.Optional(Type.String()),
}));

export const planParametersSchema = Type.Object({
  handoff: Type.Optional(Type.Object({
    strategy: Type.Optional(Type.String()),
    decision: Type.Optional(Type.String()),
    next: Type.Optional(Type.String()),
  })),
  goals: Type.Optional(Type.Array(Type.Object({ id: Type.String(), title: Type.String() }))),
  steps: Type.Optional(Type.Array(Type.Object({
    id: Type.String(),
    goalId: Type.String(),
    needs: Type.Optional(Type.Array(Type.String())),
    expected: Type.String(),
    assigneeRef: Type.String(),
  }))),
});

export const delegateParametersSchema = Type.Object({
  stepId: Type.String(),
  objective: Type.String(),
  criteria: Type.Array(Type.Object({ id: Type.String(), text: Type.String() })),
  references: compactRefsSchema,
  limits: Type.Optional(compactLimitsSchema),
});

export const ephemeralStepSchema = Type.Object({
  prefabId: Type.String(),
  label: Type.String(),
  model: Type.Optional(Type.String()),
  provider: Type.Optional(Type.String()),
  ownedPaths: Type.Optional(Type.Array(Type.String())),
  workerId: Type.Optional(Type.String()),
});

export const runStepParametersSchema = Type.Object({
  stepId: Type.String(),
  target: Type.Object({
    mode: Type.Optional(Type.Enum(["run_single_node", "run_to_node"])),
    memberRef: Type.Optional(Type.String()),
    ephemeral: Type.Optional(ephemeralStepSchema),
    references: compactRefsSchema,
    temporary: Type.Optional(Type.Object({
      persona: Type.Optional(Type.String()),
      model: Type.Optional(Type.String()),
      provider: Type.Optional(Type.String()),
      thinkingLevel: Type.Optional(Type.Enum(["off", "low", "medium", "high"])),
      maxTokens: Type.Optional(Type.Integer()),
    })),
    guidance: Type.Optional(Type.String()),
  }),
});

export const decisionParametersSchema = Type.Object({
  kind: Type.Enum(["accept", "supplement", "rework", "acknowledge", "approve", "revise", "answer", "hold_escalated"]),
  reason: Type.Optional(Type.String()),
  criterionIds: Type.Optional(Type.Array(Type.String())),
  references: compactRefsSchema,
  nextGuidance: Type.Optional(Type.String()),
  escalate: Type.Optional(Type.Object({
    kind: Type.Optional(Type.Enum(["proposal", "help"])),
    summary: Type.String(),
  })),
});

export const reviewStepParametersSchema = Type.Object({
  stepId: Type.String(),
  runId: Type.String(),
  decision: Type.Object({
    kind: Type.Enum(["accept", "rework"]),
    reason: Type.Optional(Type.String()),
    criterionIds: Type.Optional(Type.Array(Type.String())),
  }),
});

export const signParametersSchema = Type.Object({
  orderId: Type.String(),
  reportId: Type.String(),
  decision: decisionParametersSchema,
  expectedRevision: Type.Optional(Type.Integer()),
});

export const decideParametersSchema = Type.Object({
  requestId: Type.String(),
  outcome: Type.Enum(["approve", "reject", "answer"]),
  reason: Type.String(),
  expectedRequestRevision: Type.Optional(Type.Integer()),
  digest: Type.Optional(Type.String()),
  references: compactRefsSchema,
  nextGuidance: Type.Optional(Type.String()),
});

const batchRunStepArgsSchema = Type.Object({
  stepId: Type.String(),
  target: Type.Object({
    mode: Type.Optional(Type.Enum(["run_single_node", "run_to_node"])),
    memberRef: Type.Optional(Type.String()),
    ephemeral: Type.Optional(ephemeralStepSchema),
    references: compactRefsSchema,
    guidance: Type.Optional(Type.String()),
  }),
});

const batchSignArgsSchema = Type.Object({
  orderId: Type.String(),
  reportId: Type.String(),
  decision: Type.Object({
    kind: Type.Enum(["accept", "supplement", "rework", "acknowledge", "approve", "revise", "answer", "hold_escalated"]),
    reason: Type.Optional(Type.String()),
    criterionIds: Type.Optional(Type.Array(Type.String())),
    nextGuidance: Type.Optional(Type.String()),
  }),
});

const batchOrganizeArgsSchema = Type.Object({
  intents: Type.Array(Type.Object({
    kind: Type.Enum(["create", "wire", "configure"]),
    ref: Type.Optional(Type.String()),
    prefabId: Type.Optional(Type.String()),
    purpose: Type.Optional(Type.String()),
    from: Type.Optional(Type.String()),
    outPort: Type.Optional(Type.String()),
    to: Type.Optional(Type.String()),
    inPort: Type.Optional(Type.String()),
    inputBindings: Type.Optional(Type.Record(Type.String(), Type.String())),
  })),
});

const batchDelegateArgsSchema = Type.Object({
  stepId: Type.String(),
  objective: Type.String(),
  criteria: Type.Array(Type.Object({ id: Type.String(), text: Type.String() })),
  references: compactRefsSchema,
  limits: Type.Optional(Type.Object({
    maxNodes: Type.Optional(Type.Number()),
    maxDepth: Type.Optional(Type.Number()),
    parallelism: Type.Optional(Type.Number()),
    costMicros: Type.Optional(Type.Number()),
  })),
});

const batchDecideArgsSchema = Type.Object({
  requestId: Type.String(),
  outcome: Type.Enum(["approve", "reject", "answer"]),
  reason: Type.String(),
  nextGuidance: Type.Optional(Type.String()),
});

/** 助手根 `governance_dispatch_batch` 强类型辨识联合 Schema（支持统一动作别名，精简紧凑）。 */
export const assistantBatchActionSchema = Type.Union([
  Type.Object({ action: Type.Enum(["organize", "organizeScope"]), args: batchOrganizeArgsSchema }),
  Type.Object({ action: Type.Enum(["plan", "updatePlan"]), args: planParametersSchema }),
  Type.Object({ action: Type.Enum(["delegate", "issueOrder"]), args: batchDelegateArgsSchema }),
  Type.Object({ action: Type.Literal("runStep"), args: batchRunStepArgsSchema }),
  Type.Object({ action: Type.Literal("reviewStep"), args: reviewStepParametersSchema }),
  Type.Object({ action: Type.Enum(["sign", "review"]), args: batchSignArgsSchema }),
  Type.Object({ action: Type.Enum(["decide", "resolveRequest"]), args: batchDecideArgsSchema }),
]);
