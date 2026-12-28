/**
 * @calcite/runtime v2 —— 节点输出契约校验、JSON Schema 校验、修复重试提示、验收核验与钩子构建。
 *
 * 从 `v2/node-runner.ts` 拆出以满足 AG-06 单文件行数上限，零行为变化。
 */
import {
  redactErrorSecrets,
  type ArtifactRef,
  type NodeHooksV2,
  type NodeResultV2,
  type RetryErrorKind,
  type ToolTraceRecord,
} from "@calcite/contract";
import type { AcceptanceViolation, ArtifactIndex, ToolTraceLine } from "@calcite/audit";
import {
  RETRYABLE_HINTS,
  type IncomingPayload,
  type NodeRT,
  type RuntimeV2Host,
} from "./types.ts";

/** 契约修复重试的定向提示：只补“必须调用结构化工具或符合 Schema”，不改变用户原始输入。 */
export function buildContractRepairInput(rt: NodeRT, baseInput: string, error: string): string {
  const contract = rt.plan.config.outputContract;
  if (error === "custom_schema_invalid_json" || error.startsWith("custom_schema_validation_failed")) {
    const toolName = contract.toolName?.trim() || "submit_structured_output";
    const schemaText = contract.jsonSchema ? JSON.stringify(contract.jsonSchema, null, 2) : "{}";
    return (
      `${baseInput}\n\n` +
      `[系统校验 · 结构化 JSON 契约修复重试]\n` +
      `你上一次输出未通过 JSON Schema 校验（原因：${error}）。\n` +
      `请立即调用工具 ${toolName}({ data }) 提交（或直接输出纯 JSON），严格满足以下 Schema：\n` +
      "```json\n" +
      schemaText +
      "\n```"
    );
  }
  const tool =
    error === "planner_missing_plan" && rt.plan.config.specCarrierPath
      ? "submit_spec"
      : (contract.toolName ??
        (error === "planner_missing_plan"
          ? "submit_plan"
          : error === "judge_missing_verdict"
            ? "judge_decision"
            : "submit_spec"));
  const what =
    error === "planner_missing_plan"
      ? "结构化任务计划（plan）"
      : error === "judge_missing_verdict"
        ? "结构化验收结论（PASS / REJECT）"
        : "结构化规格（spec）";
  return (
    `${baseInput}\n\n` +
    `[系统校验 · 契约修复重试]\n` +
    `你上一次回答没有调用工具 ${tool} 提交${what}，导致本轮被判失败。` +
    `请立即调用 ${tool} 提交结构化结果；不要用普通文本回答。`
  );
}

/** W21-5：Judge 验收条款格式/证据违规的定向自修复提示。 */
export function buildAcceptanceRepairInput(
  rt: NodeRT,
  baseInput: string,
  declared: string[],
  violations: AcceptanceViolation[],
): string {
  const tool = rt.plan.config.outputContract.toolName ?? "judge_decision";
  const needsToolEvidence = violations.some((v) => v.reason === "unverifiable");
  const violationLines = violations
    .map((v) => `- ${v.criterion}（${v.reason}${v.detail ? `: ${v.detail}` : ""}）`)
    .join("\n");
  const declaredLines = declared.map((c, idx) => `${idx + 1}. ${c}`).join("\n");
  return (
    `${baseInput}\n\n` +
    `[系统校验 · Judge 验收契约自修复重试]\n` +
    `你上一次调用 ${tool} 返回 PASS，但未通过逐字验收核验，具体违规项：\n` +
    `${violationLines}\n\n` +
    `请严格遵守以下要求后重新调用 ${tool}：\n` +
    `1. conditions 中的每条 criterion 必须逐字照抄下列声明条款，不得删改或同义改写：\n` +
    `${declaredLines}\n` +
    (needsToolEvidence
      ? `2. 至少先调用一次只读核验/检查工具（如 read/grep/ls 或测试命令）获得真实证据后再提交 PASS；人类可读路径说明写入 evidenceNote，evidenceRef 可省略由系统自动绑定。\n`
      : `2. 确认所有条款均覆盖后再提交 PASS（若实际未满足请直接提交 REJECT）。\n`)
  );
}

export function classifyError(message: string): RetryErrorKind {
  // 结构化契约缺失不是工具执行失败，而是模型偶发用自然语言代替 tool call；
  // 归入 schema_error，配置 retryOn 时可命中，并配合下面的契约修复重试。
  if (
    message === "planner_missing_plan" ||
    message === "assistant_missing_spec" ||
    message === "judge_missing_verdict" ||
    message === "judge_invalid_route" ||
    message === "custom_schema_invalid_json" ||
    message.startsWith("custom_schema_validation_failed")
  ) {
    return "schema_error";
  }
  for (const [kind, pattern] of Object.entries(RETRYABLE_HINTS)) {
    if (pattern.test(message)) return kind as RetryErrorKind;
  }
  return "tool_error";
}

// ── Step 5 输出契约 ─────────────────────────────────────

function parseStructuredJsonCandidate(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  const candidates: string[] = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  for (const cand of candidates) {
    try {
      return { ok: true, value: JSON.parse(cand) };
    } catch {
      /* try next */
    }
  }
  const objStart = trimmed.indexOf("{");
  const objEnd = trimmed.lastIndexOf("}");
  if (objStart >= 0 && objEnd > objStart) {
    try {
      return { ok: true, value: JSON.parse(trimmed.slice(objStart, objEnd + 1)) };
    } catch {
      /* ignore */
    }
  }
  const arrStart = trimmed.indexOf("[");
  const arrEnd = trimmed.lastIndexOf("]");
  if (arrStart >= 0 && arrEnd > arrStart) {
    try {
      return { ok: true, value: JSON.parse(trimmed.slice(arrStart, arrEnd + 1)) };
    } catch {
      /* ignore */
    }
  }
  return { ok: false };
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "string":
      return typeof value === "string";
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

export function validateJsonSchemaValue(
  value: unknown,
  schema: Record<string, unknown>,
  path = "$",
): string[] {
  const errors: string[] = [];
  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? schema.type.filter((t): t is string => typeof t === "string")
      : typeof schema.type === "string"
        ? [schema.type]
        : [];
    if (allowedTypes.length > 0 && !allowedTypes.some((t) => matchesJsonType(value, t))) {
      errors.push(`${path}: expected type ${allowedTypes.join("|")}`);
      return errors;
    }
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some((item) => item === value)) {
      errors.push(`${path}: value not in enum [${schema.enum.map(String).join(", ")}]`);
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: length ${value.length} < minLength ${schema.minLength}`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: length ${value.length} < minItems ${schema.minItems}`);
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as Record<string, unknown>;
      for (let i = 0; i < value.length; i += 1) {
        errors.push(...validateJsonSchemaValue(value[i], itemSchema, `${path}[${i}]`));
      }
    }
  } else if (typeof value === "object" && value !== null) {
    const rec = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !(reqKey in rec)) {
          errors.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }
    if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
      for (const [propKey, propSchema] of Object.entries(schema.properties as Record<string, unknown>)) {
        if (propKey in rec && propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)) {
          errors.push(
            ...validateJsonSchemaValue(rec[propKey], propSchema as Record<string, unknown>, `${path}.${propKey}`),
          );
        }
      }
    }
  }
  return errors;
}

export function validateOutputContract(rt: NodeRT, result: NodeResultV2): void {
  const contract = rt.plan.config.outputContract;
  if (contract.mode === "plan_json" && result.plan === undefined) {
    result.error = "planner_missing_plan";
    return;
  }
  if (contract.mode === "spec_json" && result.spec === undefined) {
    result.error = "assistant_missing_spec";
    return;
  }
  if (contract.mode === "custom_schema") {
    let parsedValue: unknown;
    let hasValue = false;
    if (result.spec !== undefined) {
      parsedValue =
        Object.keys(result.spec).length === 1 && "value" in result.spec
          ? result.spec.value
          : result.spec;
      hasValue = true;
    } else {
      const parsed = parseStructuredJsonCandidate(result.content ?? "");
      if (parsed.ok) {
        parsedValue = parsed.value;
        hasValue = true;
      }
    }
    if (!hasValue) {
      result.error = "custom_schema_invalid_json";
      return;
    }
    if (contract.jsonSchema && typeof contract.jsonSchema === "object") {
      const violations = validateJsonSchemaValue(parsedValue, contract.jsonSchema);
      if (violations.length > 0) {
        result.error = `custom_schema_validation_failed: ${violations.slice(0, 6).join("; ")}`;
        return;
      }
    }
    result.content = JSON.stringify(parsedValue, null, 2);
    result.spec =
      parsedValue !== null && typeof parsedValue === "object" && !Array.isArray(parsedValue)
        ? (parsedValue as Record<string, unknown>)
        : { value: parsedValue };
    return;
  }
  if (rt.plan.primitive !== "judge") return;
  if (contract.mode === "verdict" && result.verdict === undefined) {
    // W20-8（supersede specs/03 §2 Step 5）：裁判未调用判定工具提交结构化结论不再伪造 REJECT，
    // 显式报 judge_missing_verdict（有 error 边走降级，无 error 边判 node_failed / run failed）。
    result.error = "judge_missing_verdict";
    return;
  }
  if (contract.mode === "route") {
    const allowed = new Set<string>([
      ...(contract.routes ?? []),
      ...Object.keys(rt.plan.conditionalOutgoing ?? {}),
      "*",
    ]);
    const chosen =
      Array.isArray(result.routes) && result.routes.length > 0
        ? result.routes
        : result.route !== undefined
          ? [result.route]
          : [];
    if (chosen.length === 0 || chosen.some((r) => !allowed.has(r))) {
      result.error = "judge_invalid_route";
    }
  }
}

// ── Step 7 验收与 assurance ─────────────────────────────

export function enforceAcceptance(
  host: RuntimeV2Host,
  rt: NodeRT,
  result: NodeResultV2,
  traces: ToolTraceLine[],
): void {
  if (rt.plan.primitive !== "judge") return;
  const declared = rt.plan.config.outputContract.acceptance;
  if (declared === undefined || declared.length === 0) return;
  const check = host.acceptance.verify(declared, result.conditions, traces, {
    now: host.now(),
    ...(rt.plan.config.outputContract.evidencePolicy !== undefined
      ? { evidencePolicy: rt.plan.config.outputContract.evidencePolicy }
      : {}),
  });
  if (!check.ok && result.verdict === "PASS") {
    result.verdict = "REJECT";
    result.reason = `[验收核验未通过] ${check.violations
      .map((violation) => `${violation.criterion}:${violation.reason}`)
      .join("；")}`;
  }
  result.conditions = check.checked;
}

export function buildArtifactIndex(
  host: RuntimeV2Host,
  ownRefs: ArtifactRef[],
  inputsByEdge: Record<string, IncomingPayload>,
  nowTs: number,
): ArtifactIndex {
  // W21-R4 P2-4：仅汇总本次运行已落盘产物（runArtifacts）+ 当前节点上游入边留档产物 + 本节点产物，
  // 绝不扫描全工作区无关历史产物污染四眼认证。
  const index: ArtifactIndex = { ...host.runArtifacts };
  for (const payload of Object.values(inputsByEdge)) {
    if (payload.fromEntry <= 0) continue;
    try {
      const up = host.archive.getEntry(
        host.graphId,
        host.branchId,
        payload.fromNodeUid,
        payload.fromEntry,
      );
      if (!up) continue;
      for (const ref of up.artifactRefs) {
        if (index[ref.path] === undefined) {
          index[ref.path] = {
            path: ref.path,
            version: ref.version,
            producerNodeUid: ref.producerNodeUid,
            writtenAt: up.timestamp,
          };
        }
      }
    } catch {
      /* 上游留档不可读时忽略 */
    }
  }
  for (const ref of ownRefs) {
    if (index[ref.path] === undefined) {
      index[ref.path] = {
        path: ref.path,
        version: ref.version,
        producerNodeUid: ref.producerNodeUid,
        writtenAt: nowTs,
      };
    }
  }
  return index;
}

export function toTraceLines(
  host: RuntimeV2Host,
  uid: string,
  _entry: number,
  traces: ToolTraceRecord[],
  fallbackTestResult?: { passed: number; failed: number; skipped: number },
): ToolTraceLine[] {
  // 同一 traceId 先发 running 再发 ok/error：按 traceId 归并保留终态，防止旧 running 遮蔽真实 ok 证据。
  const merged = new Map<string, ToolTraceRecord>();
  for (const trace of traces) {
    if (trace.nodeUid !== uid) continue;
    merged.set(trace.traceId, trace);
  }
  const list = [...merged.values()];
  return list.map((trace, index) => {
    const explicitTestResult = (trace as { testResult?: ToolTraceLine["testResult"] }).testResult;
    const testResult =
      explicitTestResult ?? (list.length === 1 && fallbackTestResult ? fallbackTestResult : undefined);
    return {
      id: trace.traceId,
      runId: trace.runId || host.runId,
      nodeUid: trace.nodeUid,
      entry: trace.entry,
      tool: trace.toolName,
      phase: "end" as const,
      status: trace.status,
      ...(trace.exitCode !== undefined ? { exitCode: trace.exitCode } : {}),
      seq: index + 1,
      ...(trace.startedAt !== undefined ? { startedAt: trace.startedAt } : {}),
      ...(trace.endedAt !== undefined ? { endedAt: trace.endedAt } : {}),
      ...(trace.durationMs !== undefined ? { durationMs: trace.durationMs } : {}),
      ...(trace.args !== undefined ? { args: trace.args } : {}),
      ...(trace.result !== undefined ? { result: trace.result } : {}),
      ...(trace.error !== undefined ? { error: redactErrorSecrets(trace.error) } : {}),
      ...(testResult !== undefined ? { testResult } : {}),
      summary: typeof trace.result === "string" ? trace.result.slice(0, 200) : "",
      truncated: trace.truncated ?? false,
      redacted: trace.redacted ?? false,
    };
  });
}

export function buildHooks(
  host: RuntimeV2Host,
  rt: NodeRT,
  entry: number,
  traces: ToolTraceRecord[],
): NodeHooksV2 {
  const supervisor = host.deps.supervisor;
  const hooks: NodeHooksV2 = {
    onToolTrace: (trace) => {
      const normalized: ToolTraceRecord = {
        ...trace,
        runId: trace.runId || host.runId,
        nodeUid: rt.plan.uid,
        entry,
        ...(typeof trace.error === "string" ? { error: redactErrorSecrets(trace.error) } : {}),
      };
      traces.push(normalized);
      host.deps.onToolTrace?.(normalized);
      // 兜底：执行器未接入预算时，按真实工具轨迹计数并立即中止。
      // 一次工具调用会产生 running + ok/error 两条轨迹；只按完成态计数，避免预算翻倍。
      if (normalized.status !== "running") {
        const exhaustion = host.runBudget?.noteToolTrace();
        if (exhaustion) {
          host.emitBudgetExhausted("stopped", exhaustion);
          host.abort.abort();
        }
      }
    },
    blackboardRead: (key) => {
      const cfg = rt.plan.config;
      const allowed =
        cfg.blackboardReads.includes(key) ||
        cfg.blackboardWrites.includes(key) ||
        cfg.stateBinding?.messagesKey === key ||
        cfg.stateBinding?.writeKey === key ||
        Boolean(cfg.stateBinding?.readKeys?.includes(key)) ||
        cfg.toolNode?.messagesKey === key ||
        Boolean(cfg.gate?.editableStateKeys?.includes(key)) ||
        Boolean(cfg.interrupt?.editableStateKeys?.includes(key)) ||
        Boolean(
          cfg.workBrowser?.enableAppBridge &&
            cfg.workBrowser.bridgeBlackboardKeys?.includes(key),
        );
      if (!allowed) return undefined;
      return host.archive.readBlackboard(
        host.graphId,
        host.branchId,
        host.threadId ? { threadId: host.threadId } : undefined,
      )[key]?.value;
    },
    blackboardWrite: async (key, value) => {
      const cfg = rt.plan.config;
      const allowed =
        cfg.blackboardWrites.includes(key) ||
        cfg.stateBinding?.messagesKey === key ||
        cfg.stateBinding?.writeKey === key ||
        cfg.toolNode?.messagesKey === key ||
        Boolean(cfg.gate?.editableStateKeys?.includes(key)) ||
        Boolean(cfg.interrupt?.editableStateKeys?.includes(key)) ||
        Boolean(
          cfg.workBrowser?.enableAppBridge &&
            cfg.workBrowser.bridgeBlackboardKeys?.includes(key),
        );
      if (!allowed) {
        throw new Error(`节点 ${rt.plan.uid} 未声明可写黑板键 '${key}'`);
      }
      const reducer = host.plan.blackboard?.[key]?.reducer;
      const writeOpts =
        reducer || host.threadId
          ? { ...(reducer ? { reducer } : {}), ...(host.threadId ? { threadId: host.threadId } : {}) }
          : undefined;
      const written = await host.archive.writeBlackboard(
        host.graphId,
        host.branchId,
        key,
        value,
        rt.plan.uid,
        writeOpts,
      );
      host.emit("blackboard_written", rt.plan.uid, undefined, {
        key,
        value: written.value ?? value,
        version: written.version,
        updatedBy: rt.plan.uid,
      });
      return written;
    },
    emitSignal: (signal) => {
      host.enqueueSignal({
        ...signal,
        nodeUid: signal.nodeUid || rt.plan.uid,
      });
    },
    onProgress: (ev) => {
      host.emit("node_progress", rt.plan.uid, undefined, {
        entry,
        phase: ev.phase,
        completed: ev.completed,
        total: ev.total,
        ...(ev.currentItem !== undefined ? { currentItem: ev.currentItem } : {}),
        ...(ev.message !== undefined ? { message: ev.message } : {}),
        ...(ev.partialAttachments && ev.partialAttachments.length > 0
          ? { partialAttachments: ev.partialAttachments }
          : {}),
      });
    },
  };
  if (supervisor) {
    hooks.askHuman = (nodeUid, text) => supervisor.ask({ nodeId: nodeUid, text });
    if (supervisor.askGate) {
      const askGate = supervisor.askGate.bind(supervisor);
      hooks.askGate = async (request) => {
        host.pauseActiveTimer();
        try {
          return await askGate(request.entry !== undefined ? request : { ...request, entry });
        } finally {
          if (!host.cancelled && !host.pauseRequested) host.resumeActiveTimer();
        }
      };
    }
  }
  return hooks;
}
