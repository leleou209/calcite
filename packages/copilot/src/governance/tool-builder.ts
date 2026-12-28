/**
 * @calcite/copilot —— 助手根治理工具装配与白名单守卫。
 */
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseEscalationLink, parseTaskReferences, REPORT_KINDS, type Governance as G } from "@calcite/contract";
import { ASSISTANT_TOOL_NAMES, CopilotSecurityError, VAULT_ASSISTANT_TOOL_NAMES } from "../tools.ts";
import {
  ASSISTANT_GOVERNANCE_FORBIDDEN_TOOLS,
  defaultStartPolicy,
  type AssistantGovernanceClaim,
  type AssistantGovernanceStartInput,
  type AssistantGovernanceToolDeps,
} from "./types.ts";
import {
  asArray,
  bool,
  decideParametersSchema,
  delegateParametersSchema,
  escalationLinkSchema,
  exact,
  fail,
  integer,
  isRecord,
  optionalLimitsSchema,
  organizeParameters,
  parseCriteria,
  parseIntents,
  parseLimits,
  parsePolicy,
  parseProofs,
  planParametersSchema,
  referencesSchema,
  signParametersSchema,
  startPolicySchema,
  text,
  token,
} from "./validators.ts";
import { activeRootsOf, readGovernanceView, scopeGovernanceView } from "./view-projection.ts";
import {
  buildAssistantBatchAndStepTools,
  DEFAULT_MAX_BATCH_SIZE,
  errorResult,
  executeSignAction,
  MAX_BATCH_SIZE_CEILING,
  parseDecideInput,
  parseDelegateInput,
  parsePlanInput,
  parseSignInput,
  textResult,
} from "./batch-tools.ts";

type AssistantGovernanceBatchDeps = AssistantGovernanceToolDeps & {
  allowBatchDispatch?: boolean;
  maxBatchSize?: number;
};

function requireClaim(deps: AssistantGovernanceToolDeps): AssistantGovernanceClaim {
  if (!deps.claim) fail("该操作只能在治理回合内执行；当前是用户对话回合");
  return deps.claim;
}

async function resolveRootRevision(
  deps: AssistantGovernanceToolDeps,
  orderId: string,
  supplied: unknown,
): Promise<number> {
  if (supplied !== undefined) {
    return integer(supplied, "expectedRevision", 1, Number.MAX_SAFE_INTEGER);
  }
  if (deps.claim && deps.claim.state.order.id === orderId) {
    return deps.claim.state.order.revision;
  }
  const activeRoots = await activeRootsOf(deps.host);
  const match = activeRoots.find((root) => root.orderId === orderId);
  if (match) return match.revision;
  fail(`找不到活跃根任务 ${orderId} 的当前 revision；请先 governance_view 确认或显式传入 expectedRevision`);
}

/**
 * 构造助手根治理工具。
 * - 聊天回合（无 claim）：只暴露 governance_start / governance_view / governance_revise_root / governance_stop_root (+ board/steer)；
 * - 治理回合（有 claim）：暴露推进动作，绝不暴露 governance_start（防止治理回合自我增殖）。
 */
export function buildAssistantGovernanceTools(deps: AssistantGovernanceToolDeps): ToolDefinition[] {
  const { host, threadId } = deps;
  let wrote = false;
  let inFlight = false;
  const assertCanWrite = (): void => {
    if (wrote) throw new Error("一次治理回合只能提交一个写入；请结束本轮，宿主会再次唤醒");
    if (inFlight) throw new Error("当前回合已有治理写入正在执行，请等待返回");
  };
  const markWrite = (): void => {
    if (wrote) throw new Error("一次治理回合只能提交一个写入；请结束本轮，宿主会再次唤醒");
    wrote = true;
  };
  const call = (
    claim: AssistantGovernanceClaim,
    tool: string,
    toolCallId: string,
    revision = claim.ctx.revision,
  ): G.ToolCall => ({
    ...claim.ctx,
    revision,
    actionId: claim.actionId(tool, toolCallId),
  });

  const start = defineTool({
    name: "governance_start",
    label: "开治理根任务",
    description:
      "把用户对话目标开成治理根任务（assignee 为本助手会话），身份与幂等键由宿主注入。" +
      "默认无预算、无硬截止直接开单：limits 可整体省略或只给部分结构上限，cost 缺省 0。" +
      "省略 policy 时使用允许扩散、但不预填组织计划/节点名单/下级数量的产品默认策略。" +
      "不要替用户填写硬截止；如用户明确提出具体截止日期与时区，先在对话中请用户在治理表单/控制入口确认。",
    parameters: Type.Object(
      {
        objective: Type.String({ description: "根任务目标（复杂、多部分或需可追溯交付时使用治理链推进）。" }),
        criteria: Type.Array(
          Type.Object({ id: Type.String(), text: Type.String() }),
          { description: "验收标准；至少 1 项，id 唯一。" },
        ),
        limits: Type.Optional(optionalLimitsSchema),
        mode: Type.Union([Type.Literal("proposal"), Type.Literal("bounded")]),
        policy: Type.Optional(startPolicySchema),
        supersedeRoot: Type.Optional(Type.Object({
          orderId: Type.String(),
          expectedRevision: Type.Integer({ minimum: 1 }),
          reason: Type.Optional(Type.String()),
        }, { additionalProperties: false })),
        allowConcurrent: Type.Optional(Type.Boolean({
          description: "显式允许与现有活跃根任务并发运行（默认 false 防止意外重复开单）。",
        })),
      },
      { additionalProperties: false },
    ),
    async execute(toolCallId, params) {
      try {
        if (deps.claim) {
          fail("governance_start 只能在用户对话回合执行；治理回合请使用 plan/delegate/organize/decide/sign/report");
        }
        if (isRecord(params) && Object.hasOwn(params, "deadlineMs")) {
          fail(
            "governance_start 不再接受模型填写的 deadlineMs：硬截止时间只能由用户在治理面板或确认入口设置。" +
            "如用户未指定硬截止，请去掉 deadlineMs 字段重新调用；如用户有明确硬截止要求，请向用户展示当地日期、时区与影响范围，由用户确认后提交。",
          );
        }
        const row = exact(
          params,
          ["objective", "criteria", "mode"],
          ["limits", "policy", "supersedeRoot", "allowConcurrent"],
          "governance_start",
        );
        if (row.mode !== "proposal" && row.mode !== "bounded") fail("mode 只允许 proposal / bounded");
        const policy = row.policy === undefined ? defaultStartPolicy() : parsePolicy(row.policy);
        const limits = row.limits === undefined ? undefined : parseLimits(row.limits);
        const allowConcurrent = row.allowConcurrent === undefined ? false : bool(row.allowConcurrent, "allowConcurrent");
        let supersede: AssistantGovernanceStartInput["supersede"];
        if (row.supersedeRoot !== undefined) {
          const sup = exact(row.supersedeRoot, ["orderId", "expectedRevision"], ["reason"], "supersedeRoot");
          supersede = {
            orderId: token(sup.orderId, "supersedeRoot.orderId", 256),
            expectedRevision: integer(sup.expectedRevision, "supersedeRoot.expectedRevision", 1, Number.MAX_SAFE_INTEGER),
            ...(sup.reason !== undefined ? { reason: text(sup.reason, "supersedeRoot.reason", 1000) } : {}),
          };
        }
        const activeRoots = await activeRootsOf(host);
        if (activeRoots.length > 0 && !supersede && !allowConcurrent) {
          return textResult({
            ok: false,
            code: "active_root_exists",
            error: `当前会话已有活跃根任务 ${activeRoots.map((root) => `${root.orderId}（${root.status}）`).join("、")}；` +
              "请用 governance_revise_root 将新需求追加到现有根任务，或为 governance_start 提供 supersedeRoot 显式取代旧根任务，或先用 governance_stop_root 停止旧根任务；禁止静默并行开第二个根任务",
            activeRoots: activeRoots.map((root) => ({
              orderId: root.orderId, revision: root.revision, status: root.status, objective: root.objective,
            })),
          });
        }
        if (supersede) {
          const targetRoot = activeRoots.find((root) => root.orderId === supersede!.orderId);
          if (!targetRoot) fail("supersedeRoot 指定的根任务不是当前会话的活跃根任务");
          if (targetRoot.revision !== supersede.expectedRevision) {
            fail("supersedeRoot 的 expectedRevision 已变化，请刷新后重试");
          }
        }
        const input: AssistantGovernanceStartInput = {
          objective: text(row.objective, "objective", 4000),
          criteria: parseCriteria(row.criteria),
          ...(limits === undefined ? {} : { limits }),
          mode: row.mode,
          policy,
          ...(supersede === undefined ? {} : { supersede }),
          ...(allowConcurrent ? { allowConcurrent: true } : {}),
          idempotencyKey: `assistant-start/${deps.turnId}/${toolCallId}`,
        };
        host.authorizeStart(policy, input);
        deps.reserveRootStart?.();
        markWrite();
        const result = await host.start(input);
        deps.onRootStarted?.(result.orderId);
        return textResult({
          ok: true,
          orderId: result.orderId,
          revision: result.revision,
          note: "根任务已开单；后续治理回合会在对话空闲时自动推进",
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const reviseRoot = defineTool({
    name: "governance_revise_root",
    label: "修订活跃根任务",
    description: "Append requirement/criteria to root order.",
    parameters: Type.Object({
      orderId: Type.String(),
      expectedRevision: Type.Optional(Type.Integer()),
      requirement: Type.String(),
      criteria: Type.Optional(Type.Array(Type.Object({ id: Type.String(), text: Type.String() }))),
    }),
    async execute(toolCallId, params) {
      try {
        if (!deps.host.reviseRoot) fail("宿主未提供根任务修订能力");
        const row = exact(params, ["orderId", "requirement"], ["expectedRevision", "criteria"], "governance_revise_root");
        const orderId = token(row.orderId, "orderId", 256);
        const expectedRevision = await resolveRootRevision(deps, orderId, row.expectedRevision);
        const criteria = row.criteria === undefined ? undefined : parseCriteria(row.criteria);
        const receipt = await deps.host.reviseRoot({
          orderId,
          expectedRevision,
          requirement: text(row.requirement, "requirement", 4000),
          ...(criteria === undefined ? {} : { criteria }),
          idempotencyKey: `assistant-revise-root/${deps.turnId}/${toolCallId}`,
        });
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const stopRoot = defineTool({
    name: "governance_stop_root",
    label: "停止或取代活跃根任务",
    description: "Stop or supersede root order.",
    parameters: Type.Object({
      orderId: Type.String(),
      expectedRevision: Type.Optional(Type.Integer()),
      reason: Type.String(),
      action: Type.Optional(Type.Enum(["stop", "supersede"])),
    }),
    async execute(toolCallId, params) {
      try {
        if (!deps.host.stopRoot) fail("宿主未提供根任务停止能力");
        const row = exact(params, ["orderId", "reason"], ["expectedRevision", "action"], "governance_stop_root");
        const orderId = token(row.orderId, "orderId", 256);
        const expectedRevision = await resolveRootRevision(deps, orderId, row.expectedRevision);
        const action = row.action === undefined ? "stop" : row.action;
        if (action !== "stop" && action !== "supersede") fail("action 只支持 stop / supersede");
        const receipt = await deps.host.stopRoot({
          orderId,
          expectedRevision,
          reason: text(row.reason, "reason", 1000),
          action,
          idempotencyKey: `assistant-stop-root/${deps.turnId}/${toolCallId}`,
        });
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const view = defineTool({
    name: "governance_view",
    label: "查看治理进展",
    description: "Read governance state, evidence, missionCabinet, ephemeralWorkers, boardMessages, capabilitiesQuery, or journal.",
    parameters: Type.Object({
      orderId: Type.Optional(Type.String()),
      cursor: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Number()),
      capabilitiesQuery: Type.Optional(Type.String()),
      journal: Type.Optional(Type.Boolean()),
    }),
    async execute(toolCallId, params) {
      try {
        const row = exact(params, [], ["orderId", "cursor", "limit", "capabilitiesQuery", "journal"], "governance_view");
        if (row.journal !== undefined && typeof row.journal !== "boolean") fail("journal 必须是布尔值");
        if (row.journal) {
          exact(params, ["journal"], [], "governance_view");
          const claim = requireClaim(deps);
          if (!claim.readJournal) fail("宿主未提供工作日志");
          return textResult({ journal: claim.readJournal() });
        }
        const orderId = row.orderId === undefined ? undefined : token(row.orderId, "orderId", 256);
        const cursor = row.cursor === undefined ? undefined : token(row.cursor, "cursor", 256);
        const limit = row.limit === undefined ? undefined : integer(row.limit, "limit", 1, 200);
        const capabilitiesQuery = row.capabilitiesQuery === undefined
          ? undefined : text(row.capabilitiesQuery, "capabilitiesQuery", 200);
        const full = await readGovernanceView({
          ...host,
          view: (input) => host.view({
            ...(orderId ? { orderId } : {}),
            ...(cursor ? { cursor } : {}),
            ...(limit ? { limit } : {}),
            ...(input ?? {}),
          }),
        });
        const scoped = scopeGovernanceView(full, host.endpoint);
        const claim = deps.claim;
        const capabilities = capabilitiesQuery !== undefined && claim
          ? await claim.port.listCapabilities(call(claim, "view", toolCallId), capabilitiesQuery)
          : undefined;
        return textResult({
          ok: true,
          threadId,
          ...scoped,
          ...(capabilities ? { capabilities } : {}),
          ...(capabilitiesQuery !== undefined && !claim
            ? { capabilitiesNote: "能力列表只在治理回合内可用" } : {}),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const plan = defineTool({
    name: "governance_plan",
    label: "提交治理计划",
    description: "Update root goals/steps or handoff.",
    parameters: planParametersSchema,
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim(deps);
        assertCanWrite();
        const parsed = parsePlanInput(params);
        const receipt = await claim.port.updatePlan(call(claim, "plan", toolCallId), parsed);
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const delegate = defineTool({
    name: "governance_delegate",
    label: "委派子任务",
    description: "Delegate ready step to direct commander.",
    parameters: delegateParametersSchema,
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim(deps);
        assertCanWrite();
        const parsed = parseDelegateInput(params);
        const receipt = await claim.port.issueOrder(
          call(claim, "delegate", toolCallId),
          parsed.stepId,
          parsed.objective,
          parsed.criteria,
          parsed.limits as G.Limits,
          parsed.references,
        );
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const organize = defineTool({
    name: "governance_organize",
    label: "提交组织变更",
    description: "Submit create/wire/configure intents.",
    parameters: organizeParameters,
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim(deps);
        assertCanWrite();
        const row = exact(params, ["intents"], [], "governance_organize");
        const intents = parseIntents(row.intents);
        const receipt = await claim.port.organizeScope(call(claim, "organize", toolCallId), intents);
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const decide = defineTool({
    name: "governance_decide",
    label: "决定治理申请",
    description: "Decide pending request (approve/reject/answer).",
    parameters: decideParametersSchema,
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim(deps);
        assertCanWrite();
        const resolution = parseDecideInput(claim, host, params);
        const receipt = await claim.port.resolveRequest(call(claim, "decide", toolCallId), resolution);
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const sign = defineTool({
    name: "governance_sign",
    label: "批阅与验收治理报告",
    description: "Review child report or non-final thread.",
    parameters: signParametersSchema,
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim(deps);
        assertCanWrite();
        const parsed = parseSignInput(params);
        const res = await executeSignAction(claim, host, call(claim, "sign", toolCallId), parsed);
        markWrite();
        return textResult({ ok: true, target: res.target, receipt: res.receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const report = defineTool({
    name: "governance_report",
    label: "提交治理报告",
    description: "Submit root report (final needs accepted proofs).",
    parameters: Type.Object({
      kind: Type.Optional(Type.Enum(["progress", "proposal", "help", "milestone", "final"])),
      final: Type.Optional(Type.Boolean()),
      summary: Type.String(),
      proofs: Type.Optional(Type.Array(Type.Object({ criterionId: Type.String(), ref: Type.String() }))),
      threadId: Type.Optional(Type.String()),
      inReplyTo: Type.Optional(Type.String()),
      stepId: Type.Optional(Type.String()),
      references: referencesSchema,
    }),
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim(deps);
        assertCanWrite();
        const row = exact(
          params,
          ["summary"],
          ["final", "kind", "proofs", "threadId", "inReplyTo", "stepId", "references"],
          "governance_report",
        );
        let kind: G.ReportKind;
        let isFinal: boolean;
        if (row.kind !== undefined) {
          if (typeof row.kind !== "string" || !REPORT_KINDS.includes(row.kind as G.ReportKind)) {
            fail(`kind 只支持 ${REPORT_KINDS.join(" / ")}`);
          }
          kind = row.kind as G.ReportKind;
          isFinal = kind === "final";
          if (row.final !== undefined && bool(row.final, "final") !== isFinal) {
            fail(`kind=${kind} 与 final=${String(row.final)} 冲突`);
          }
        } else {
          if (row.final === undefined) fail("请提供 kind 或 final");
          isFinal = bool(row.final, "final");
          kind = isFinal ? "final" : "progress";
        }
        const proofs = row.proofs === undefined ? [] : parseProofs(row.proofs, isFinal ? 1 : 0);
        const receipt = await claim.port.report(call(claim, "report", toolCallId), {
          final: isFinal,
          kind,
          summary: text(row.summary, "summary", 8000),
          proofs,
          ...(row.threadId !== undefined ? { threadId: token(row.threadId, "threadId", 256) } : {}),
          ...(row.inReplyTo !== undefined ? { inReplyTo: token(row.inReplyTo, "inReplyTo", 256) } : {}),
          ...(row.stepId !== undefined ? { stepId: token(row.stepId, "stepId", 128) } : {}),
          ...(row.references !== undefined ? { references: parseTaskReferences(row.references) } : {}),
        });
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const request = defineTool({
    name: "governance_request",
    label: "向用户请示决策",
    description: "Escalate unresolved user-intent question to user.",
    parameters: Type.Object({
      reason: Type.String(),
      question: Type.String(),
      options: Type.Optional(Type.Array(Type.String())),
      recommendation: Type.Optional(Type.String()),
      references: referencesSchema,
      escalatedFrom: escalationLinkSchema,
      stepId: Type.Optional(Type.String()),
    }),
    async execute(toolCallId, params) {
      try {
        const claim = requireClaim(deps);
        assertCanWrite();
        const row = exact(
          params,
          ["reason", "question"],
          ["options", "recommendation", "references", "escalatedFrom", "stepId"],
          "governance_request",
        );
        const options = row.options === undefined ? undefined
          : asArray(row.options, "options", 1, 12).map((item, i) => text(item, `options[${i}]`, 500));
        const receipt = await claim.port.requestSupport(call(claim, "request", toolCallId), {
          kind: "support",
          reason: text(row.reason, "reason", 2000),
          question: text(row.question, "question", 4000),
          ...(options ? { options } : {}),
          ...(row.recommendation !== undefined ? { recommendation: text(row.recommendation, "recommendation", 2000) } : {}),
          ...(row.references !== undefined ? { references: parseTaskReferences(row.references) } : {}),
          ...(row.escalatedFrom !== undefined ? { escalatedFrom: parseEscalationLink(row.escalatedFrom) } : {}),
          ...(row.stepId !== undefined ? { stepId: token(row.stepId, "stepId", 128) } : {}),
        });
        markWrite();
        return textResult({ ok: true, receipt });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  });

  const batchDeps = deps as AssistantGovernanceBatchDeps;
  const maxBatchSize =
    typeof batchDeps.maxBatchSize === "number" && Number.isSafeInteger(batchDeps.maxBatchSize) && batchDeps.maxBatchSize >= 1
      ? Math.min(batchDeps.maxBatchSize, MAX_BATCH_SIZE_CEILING)
      : DEFAULT_MAX_BATCH_SIZE;

  const { dispatchBatch, runStep, reviewStep, boardPost, steer } = buildAssistantBatchAndStepTools({
    deps,
    maxBatchSize,
    requireClaim: () => requireClaim(deps),
    assertCanWrite,
    markWrite,
    setInFlight: (v) => { inFlight = v; },
    markWroteOnPartial: () => { wrote = true; },
    call,
  });

  const claim = deps.claim;
  const batchEnabled = claim !== undefined && (batchDeps.allowBatchDispatch === true ||
    (batchDeps.allowBatchDispatch !== false && (claim.teamBrief !== undefined || claim.state?.order?.limits !== undefined)));
  const directStepEnabled =
    batchEnabled &&
    typeof claim?.port?.runStep === "function" &&
    typeof claim?.port?.reviewStep === "function";
  const swarmTools: ToolDefinition[] = [
    ...(host.postBoardMessage ? [boardPost] : []),
    ...(host.steerOrder ? [steer] : []),
  ];
  return claim
    ? [
        view,
        plan,
        delegate,
        organize,
        decide,
        sign,
        report,
        request,
        reviseRoot,
        stopRoot,
        ...(batchEnabled ? [dispatchBatch] : []),
        ...(directStepEnabled ? [runStep, reviewStep] : []),
        ...swarmTools,
      ]
    : [start, view, reviseRoot, stopRoot, ...swarmTools];
}

/**
 * 治理绑定会话的工具白名单：助手原生工具 + 本次实际装配的治理工具；
 * 同时拒绝任何未装配的 governance_* 名称（防止宿主装配漂移），
 * 并硬拒绝直接写图/执行工具与 submit_proposal（纵深防御，不只靠工具隐藏）。
 */
export function assertAssistantGovernanceAllowlist(
  activeToolNames: readonly string[],
  governanceToolNames: readonly string[],
): void {
  const allowed = new Set<string>([
    ...ASSISTANT_TOOL_NAMES,
    ...VAULT_ASSISTANT_TOOL_NAMES,
    ...governanceToolNames,
  ]);
  const forbidden = activeToolNames.filter((name) =>
    ASSISTANT_GOVERNANCE_FORBIDDEN_TOOLS.has(name) ||
    !allowed.has(name) ||
    name.startsWith("governance_") && !governanceToolNames.includes(name));
  if (forbidden.length > 0) {
    throw new CopilotSecurityError(
      `助手治理会话出现越权工具：${forbidden.join(", ")}；仅允许 ${[...allowed].join(", ")}`,
    );
  }
}
