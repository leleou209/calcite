/**
 * @calcite/node-agent v2 —— PiNodeExecutorV2（worker / judge）。
 *
 * Stage 4 单元化重构：
 * - 工具装配已迁入 `./tools-pipeline/`（`ToolProvider[]` + `guardrails.ts`）与 `./core/pi-tool-assembly.ts`；
 * - 类型、提示词、输出解析、治理辅助、会话辅助、沙箱内置工具、事件流与预算看门狗均已拆入 `./core/*.ts`；
 * - 本文件仅保留执行编排生命周期、F-01 配额熔断钩子与 G22 治理模型覆盖。
 */
import type { Model } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
  resolveWithin,
  type CompiledNodePlan,
  type CommanderNodeConfig,
  type ConditionCheck,
  type CostMetrics,
  type ExecutorCreateContextV2,
  type GraphToolCallRequest,
  type MediaAttachment,
  type NodeExecutorV2,
  type NodeHooksV2,
  type NodeRequestV2,
  type NodeResultV2,
} from "@calcite/contract";
import {
  formatQuotaWaitMessage,
  type QuotaContext,
} from "./availability/index.ts";
import {
  buildCommanderGovernancePrompt,
  renderCommanderTaskBrief,
  type CommanderGovernanceBrief,
} from "./authority-skills.ts";
import {
  appendCommanderReport,
  formatCommanderReports,
  readCommanderReports,
} from "./commander-report-store.ts";
import {
  applyParentOrder,
  commanderReportPayload,
  commanderRuntimeContract,
  extractParentOrder,
  mergeCommanderState,
  parseCommanderState,
  readCommanderState,
  resolveCommanderStartState,
  settleCommanderState,
  writeCommanderState,
} from "./commander-runtime.ts";
import {
  createGovernanceTools,
  type GovernanceToolset,
  type GovernanceTurn,
} from "./governance-tools.ts";
import { GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST } from "./knowledge-tools.ts";
import {
  PathSandbox,
  collectWiredAttachmentReadPaths,
} from "./path-sandbox.ts";
import { taskMaterialIndex, withCabinetMounts } from "./task-materials.ts";
import { READONLY_MODES } from "./tools-pipeline/index.ts";
import { GLOBAL_VAULT_SIGNPOST } from "./vault-tools.ts";
import { PiBudgetAndWatchdog } from "./core/pi-budget-watchdog.ts";
import { createConfinedPiTools, type ConfinedPiToolsOptions } from "./core/pi-confined-tools.ts";
import { PiEventStreamTracker } from "./core/pi-event-stream.ts";
import {
  canWriteGovernanceCabinet,
  governanceBriefFromTurn,
  resolveGovernanceTurnToolWhitelist,
  resolveGovernanceWritableCabinetFolders,
  resolveNodeKnowledgeAccessMode,
  wrapRetainedGovernanceToolset,
} from "./core/pi-governance-helpers.ts";
import {
  extractStepDeliverableContract,
  finite,
  parseAiPortOutputs,
  redactSecrets,
  safeJson,
  stripLegacyStateBlocks,
} from "./core/pi-output-parser.ts";
import {
  GOVERNANCE_KNOWLEDGE_SIGNPOST,
  READONLY_VAULT_SIGNPOST,
  buildOutputPortsContractPrompt,
  buildSystemPrompt,
  formatMultiPortUserPrompt,
  scopedCabinetVaultSignpost,
} from "./core/pi-prompt-builder.ts";
import {
  loaderFor,
  resolveActiveModelWithGovernanceOverride,
  resolveImageAttachments,
  resolveSlotSessionDir,
} from "./core/pi-session-helpers.ts";
import {
  APP_SPECIALIST_SIGNPOST,
  WRITE_TOOLS,
  buildNodeToolsViaPipeline,
  resolveToolWhitelist,
} from "./core/pi-tool-assembly.ts";
import {
  applySingleTurnOutputAndState,
  formatMessagesBlackboardForPrompt,
  wrapToolsForSingleTurnCapture,
} from "./core/pi-single-turn.ts";
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  type BuiltTools,
  type PiExecutionBudgetPort,
  type PiNodeExecutorV2Options,
  type PiSessionCreateArgs,
  type PiSessionFactory,
  type PiSessionLike,
  type PiSinks,
  type ResolvedAttachments,
  type ResolvedImageAttachment,
} from "./core/pi-types.ts";

export {
  WRITE_TOOLS,
  MAX_IMAGE_ATTACHMENT_BYTES,
  resolveImageAttachments,
  extractStepDeliverableContract,
  resolveSlotSessionDir,
  buildOutputPortsContractPrompt,
  formatMultiPortUserPrompt,
  parseAiPortOutputs,
  buildSystemPrompt,
  stripLegacyStateBlocks,
  resolveToolWhitelist,
  canWriteGovernanceCabinet,
  resolveGovernanceWritableCabinetFolders,
  resolveNodeKnowledgeAccessMode,
  resolveGovernanceTurnToolWhitelist,
  createConfinedPiTools,
};

export type {
  ResolvedImageAttachment,
  ResolvedAttachments,
  PiSessionLike,
  PiExecutionBudgetPort,
  PiSessionCreateArgs,
  PiSessionFactory,
  PiNodeExecutorV2Options,
  ConfinedPiToolsOptions,
  ConditionCheck,
};

export type GovernanceTurnWithSession = GovernanceTurn & {
  /** SW-2：按 `(domainHash, orderId, attempt)` 派生的持久化指挥官会话键；缺省时沿用每回合新建并销毁的旧契约。 */
  sessionKey?: string;
};

type SteerablePiSession = PiSessionLike & {
  steer?: (text: string) => Promise<unknown> | unknown;
  followUp?: (text: string) => Promise<unknown> | unknown;
  isStreaming?: boolean;
};

/** 活跃/已保留的指挥官治理会话索引（sessionKey → 执行器实例），供运行时中途引导或终止释放。 */
const retainedGovernanceExecutors = new Map<string, PiNodeExecutorV2>();

/** 向指定 `sessionKey` 的在途治理会话注入中途引导；若当前无在途回合则返回 `false`。 */
export function steerGovernanceSession(sessionKey: string, text: string): boolean {
  const key = typeof sessionKey === "string" ? sessionKey.trim() : "";
  if (!key) return false;
  return retainedGovernanceExecutors.get(key)?.steerGovernanceSession(key, text) ?? false;
}

/** 显式释放指定 `sessionKey` 的保留治理会话（订单终态 / stop / pause / attempt 递增时调用）。 */
export function disposeGovernanceSession(sessionKey: string): boolean {
  const key = typeof sessionKey === "string" ? sessionKey.trim() : "";
  if (!key) return false;
  return retainedGovernanceExecutors.get(key)?.disposeGovernanceSession(key) ?? false;
}

export class PiNodeExecutorV2 implements NodeExecutorV2 {
  readonly nodeUid: string;

  private readonly node: CompiledNodePlan;
  private readonly ctx: ExecutorCreateContextV2;
  private readonly opts: PiNodeExecutorV2Options;
  private readonly hooks?: NodeHooksV2;
  private currentHooks?: NodeHooksV2;
  private readonly sessionDir: string;
  private readonly persistent: boolean;
  private commanderState: CommanderNodeConfig | undefined;
  private governance: GovernanceToolset | null = null;
  private governanceBrief: CommanderGovernanceBrief | undefined;
  private governanceModelOverride: { provider?: string; model?: string } | undefined;
  private governanceSessionKey: string | null = null;
  private governanceSessionModelKey = "";
  private governanceTurnInFlight = false;
  private governanceTurnFailed = false;
  private activeModel: Model<any> | undefined;
  private currentDeliverableContract = "";

  private session: PiSessionLike | null = null;
  private sessionCwd: string | null = null;
  private sessionMountsKey = "";
  private currentCwd: string;
  private currentSandbox: PathSandbox | null = null;
  private mcpDispose: (() => Promise<void>) | null = null;
  private unsubscribe: (() => void) | null = null;
  private freshNext = false;
  private started = false;
  private currentEntry = 1;
  private currentBlackboard: Record<string, { value: unknown; version: number }> = {};
  private currentSystemPrompt: string;
  private sinks: PiSinks = { verdict: {}, plan: {}, spec: {}, structured: {} };
  private lastStats: ReturnType<PiSessionLike["getSessionStats"]> | undefined;
  private producedAttachments: MediaAttachment[] = [];
  private execStartedAt = 0;
  private singleTurnCapturedToolCalls: GraphToolCallRequest[] = [];
  private singleTurnDeferredAbort = false;

  private readonly guard: PiBudgetAndWatchdog;
  private readonly events: PiEventStreamTracker;

  constructor(opts: PiNodeExecutorV2Options) {
    this.node = opts.node;
    this.nodeUid = opts.node.uid;
    this.ctx = opts.ctx;
    this.opts = opts;
    this.hooks = opts.hooks ?? opts.ctx.hooks;
    this.currentHooks = this.hooks;
    this.currentCwd = opts.ctx.workspaceDir;
    this.currentSystemPrompt = buildSystemPrompt(opts.node.config, {});
    this.persistent = opts.node.config.session?.persistent !== false;
    this.sessionDir = opts.ctx.sessionDir
      ? resolveWithin(opts.ctx.workspaceDir, opts.ctx.sessionDir)
      : resolveSlotSessionDir(opts.ctx.workspaceDir, opts.ctx.graphId, opts.ctx.branchId, opts.node.uid);

    this.guard = new PiBudgetAndWatchdog({
      nodeUid: this.nodeUid,
      getBudget: () => this.opts.runBudget,
      getSession: () => this.session,
      getHooks: () => this.currentHooks,
      getEntry: () => this.currentEntry,
      getExecStartedAt: () => this.execStartedAt,
      getDeliverableContract: () => this.currentDeliverableContract,
    });
    this.events = new PiEventStreamTracker({
      nodeUid: this.nodeUid,
      runId: this.ctx.runId,
      branchId: this.ctx.branchId,
      verdictToolName: this.node.config.outputContract?.toolName ?? "judge_decision",
      streamThrottleMs: opts.streamThrottleMs ?? 120,
      getEntry: () => this.currentEntry,
      getHooks: () => this.currentHooks,
      getExecStartedAt: () => this.execStartedAt,
      onAnyEvent: () => this.guard.rearmRequestWatchdog(),
    });
  }

  /** 封装真实 SessionManager.forkFrom：分支分叉时使用，禁止手工 fs.cp 运行中的 session。 */
  static forkSession(sourcePath: string, targetCwd: string, targetSessionDir?: string): SessionManager {
    return SessionManager.forkFrom(sourcePath, targetCwd, targetSessionDir);
  }

  static steerGovernanceSession(sessionKey: string, text: string): boolean {
    return steerGovernanceSession(sessionKey, text);
  }

  static disposeGovernanceSession(sessionKey: string): boolean {
    return disposeGovernanceSession(sessionKey);
  }

  getGovernanceSessionKey(): string | null {
    return this.governanceSessionKey;
  }

  /**
   * SW-2：向当前活跃在途的治理会话推送中途引导（优先 Pi `steer`，次选 `followUp`）。
   * 若会话未在执行中或底层不支持中途插队，返回 `false` 以便运行时入队并在下回合立即唤醒注入。
   */
  steerGovernanceSession(sessionKey: string, text: string): boolean {
    const key = typeof sessionKey === "string" ? sessionKey.trim() : "";
    const directive = typeof text === "string" ? text.trim() : "";
    if (!key || !directive) return false;
    if (this.governanceSessionKey !== key || !this.session || !this.governanceTurnInFlight) {
      return false;
    }
    const steerable = this.session as SteerablePiSession;
    if (typeof steerable.steer === "function") {
      void Promise.resolve(steerable.steer(directive)).catch(() => undefined);
      return true;
    }
    if (typeof steerable.followUp === "function") {
      void Promise.resolve(steerable.followUp(directive)).catch(() => undefined);
      return true;
    }
    return false;
  }

  /**
   * SW-2：释放保留的指挥官治理会话。指定 `sessionKey` 时仅在键匹配时释放；省略则无条件清理。
   */
  disposeGovernanceSession(sessionKey?: string): boolean {
    if (sessionKey !== undefined && this.governanceSessionKey !== sessionKey) {
      return false;
    }
    const hadSession = this.session !== null || this.governanceSessionKey !== null;
    if (this.governanceSessionKey !== null) {
      if (retainedGovernanceExecutors.get(this.governanceSessionKey) === this) {
        retainedGovernanceExecutors.delete(this.governanceSessionKey);
      }
      this.governanceSessionKey = null;
      this.governanceSessionModelKey = "";
    }
    this.governanceTurnInFlight = false;
    this.governanceTurnFailed = false;
    this.disposeSession();
    this.started = false;
    this.freshNext = true;
    return hadSession;
  }

  getSessionDir(): string {
    return this.sessionDir;
  }

  getActiveToolNames(): string[] {
    return this.session?.getActiveToolNames?.() ?? [];
  }

  getLastSessionStats(): ReturnType<PiSessionLike["getSessionStats"]> | undefined {
    return this.lastStats;
  }

  async execute(req: NodeRequestV2): Promise<NodeResultV2> {
    if (req.signal?.aborted) return { content: "", error: "aborted" };
    const priorExhaustion = this.opts.runBudget?.exhausted();
    if (priorExhaustion) {
      this.guard.budgetStopReason = priorExhaustion.reason;
      return { content: "", error: this.guard.budgetExhaustedError() };
    }
    const mounts = this.node.config.cabinetMounts;
    if (mounts !== undefined) {
      try {
        req = { ...req, taskMaterials: withCabinetMounts(mounts, req.taskMaterials, this.opts.vault) };
      } catch (cause) {
        return { content: "", error: this.node.config.label + " · " + redactSecrets((cause as Error).message) };
      }
    }
    this.currentEntry = req.entry;
    this.currentCwd = req.cwd || this.ctx.workspaceDir;
    this.currentHooks =
      this.hooks && req.hooks
        ? { ...this.hooks, ...req.hooks }
        : req.hooks ?? this.hooks;
    this.currentBlackboard = req.blackboardSlice ?? {};
    this.currentDeliverableContract = extractStepDeliverableContract(String(req.input ?? ""));
    const isCommander = this.node.config.authority?.role === "commander";
    let governanceTurn: GovernanceTurn | undefined;
    this.governanceBrief = undefined;
    if (isCommander && this.opts.governanceTurn) {
      try {
        governanceTurn = await this.opts.governanceTurn({ node: this.node, ctx: this.ctx, request: req });
      } catch (err) {
        return { content: "", error: `governance_turn_failed: ${redactSecrets((err as Error).message)}` };
      }
      if (governanceTurn) {
        try {
          const rawKey = (governanceTurn as GovernanceTurnWithSession).sessionKey;
          const nextSessionKey = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
          const nextModelKey = JSON.stringify(governanceTurn.modelOverride ?? null);
          const canReuseRetained =
            nextSessionKey !== null &&
            this.governanceSessionKey === nextSessionKey &&
            this.governanceSessionModelKey === nextModelKey &&
            this.session !== null;
          if (!canReuseRetained) {
            if (this.governanceSessionKey !== null && retainedGovernanceExecutors.get(this.governanceSessionKey) === this) {
              retainedGovernanceExecutors.delete(this.governanceSessionKey);
            }
            this.disposeSession();
            this.started = false;
            this.freshNext = true;
          }
          this.governanceSessionKey = nextSessionKey;
          this.governanceSessionModelKey = nextSessionKey !== null ? nextModelKey : "";
          this.governanceTurnFailed = false;
          if (nextSessionKey !== null) {
            retainedGovernanceExecutors.set(nextSessionKey, this);
          }
          this.governanceModelOverride = governanceTurn.modelOverride;
          this.guard.requestTimeoutMs = governanceTurn.requestTimeoutMs;
          this.governance = createGovernanceTools(governanceTurn);
          this.governanceBrief = governanceBriefFromTurn(governanceTurn);
        } catch (err) {
          this.governanceTurnFailed = true;
          try {
            await governanceTurn.release?.();
          } catch {
            /* 释放失败不能覆盖真正的构造错误 */
          }
          return {
            content: "",
            error: `governance_turn_invalid: ${redactSecrets((err as Error).message)}`,
          };
        }
      }
    }
    const legacyCommander = isCommander && !governanceTurn;
    this.currentSandbox = this.createSandbox(this.currentCwd, req);
    const resolvedCommanderState = legacyCommander
      ? resolveCommanderStartState(readCommanderState(this.sessionDir), this.node.config.commander)
      : undefined;
    this.commanderState =
      resolvedCommanderState && this.node.config.authority?.parentCommanderId
        ? applyParentOrder(resolvedCommanderState, extractParentOrder(String(req.input ?? "")))
        : resolvedCommanderState;
    this.currentSystemPrompt = this.composeTurnSystemPrompt();
    this.resetTurnState();

    // F-01：共享供应商配额熔断预检。
    let preflightModel: Model<any> | undefined;
    try {
      preflightModel = this.resolveActiveModel();
    } catch {
      /* 若模型覆盖本身非法，交由 ensureSession 按既有逻辑 fail-loud */
    }
    const quotaCtx = this.quotaContextFor(preflightModel);
    let acquiredProbeScopeId: string | undefined;
    let probeResolved = false;
    if (this.opts.availability && quotaCtx) {
      const gate = this.opts.availability.checkQuotaGate(quotaCtx);
      if (!gate.allowed) {
        if (gate.probeNeeded && this.opts.availability.acquireRecoveryProbe(gate.state.scopeId)) {
          acquiredProbeScopeId = gate.state.scopeId;
        } else {
          this.governanceTurnFailed = true;
          await this.endGovernance();
          return { content: "", error: formatQuotaWaitMessage(gate.state) };
        }
      }
    }

    let session: PiSessionLike;
    try {
      session = await this.ensureSession(req);
    } catch (err) {
      if (acquiredProbeScopeId) this.opts.availability?.releaseRecoveryProbe(acquiredProbeScopeId);
      this.governanceTurnFailed = true;
      await this.endGovernance();
      return { content: "", error: `session_open_failed: ${redactSecrets((err as Error).message)}` };
    }

    const activeQuotaCtx = this.quotaContextFor(this.activeModel ?? preflightModel) ?? quotaCtx;
    const startedAt = Date.now();
    this.guard.armBudgetWallClock();
    const onAbort = (): void => {
      void session.abort().catch(() => undefined);
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const resolved = resolveImageAttachments(
        req.attachments,
        this.currentCwd,
        this.opts.resolveMountUri,
        this.currentSandbox ?? undefined,
      );
      if (req.taskMaterials?.length) {
        const index = taskMaterialIndex(req.taskMaterials).map(({ digest, ...item }) => item);
        resolved.references.push("Assigned materials (read_task_reference by index): " + JSON.stringify(index));
      }
      const structuredInput = formatMultiPortUserPrompt(
        req.input,
        req.portInputs,
        this.node.config.ports?.inputs,
      );
      const messagesKey = this.node.config.stateBinding?.messagesKey?.trim();
      const messagesBlock = messagesKey
        ? formatMessagesBlackboardForPrompt(req.blackboardSlice[messagesKey]?.value)
        : "";
      const inputWithHistory = messagesBlock ? `${messagesBlock}\n\n[本轮输入]\n${structuredInput}` : structuredInput;
      const rawPromptText =
        resolved.references.length > 0
          ? `${inputWithHistory}\n\n${resolved.references.join("\n")}`
          : inputWithHistory;
      const isolatedPrompt = this.governance ? stripLegacyStateBlocks(rawPromptText) : rawPromptText;
      const retainedBriefDelta =
        this.governance && this.governanceSessionKey !== null
          ? renderCommanderTaskBrief(this.governanceBrief)
          : "";
      const promptWithBrief =
        retainedBriefDelta && isolatedPrompt
          ? `${retainedBriefDelta}\n\n${isolatedPrompt}`
          : retainedBriefDelta || isolatedPrompt;
      const promptText =
        this.governance && promptWithBrief === ""
          ? "请按当前回合的治理工具与收件箱继续推进。"
          : promptWithBrief;
      const modelInput = (this.opts.model as { input?: unknown } | undefined)?.input;
      const modelSupportsImage = !Array.isArray(modelInput) || modelInput.includes("image");
      this.governanceTurnInFlight = this.governance !== null;
      try {
        if (this.started && this.governance !== null) {
          // SW-2：保留的指挥官会话复用同一内存历史与提示缓存；使用 prompt(expandPromptTemplates:false)
          // 在真实 AgentSession 上等价于 sendUserMessage 续写同会话，且兼容测试桩会话。
          const followUpText =
            resolved.imageReferences.length > 0
              ? `${promptText}\n\n${resolved.imageReferences.join("\n")}`
              : promptText;
          await session.prompt(followUpText, { expandPromptTemplates: false });
        } else if (this.started) {
          const followUpText =
            resolved.imageReferences.length > 0
              ? `${promptText}\n\n${resolved.imageReferences.join("\n")}`
              : promptText;
          await session.sendUserMessage(followUpText);
        } else if (resolved.images.length > 0 && modelSupportsImage) {
          try {
            await session.prompt(promptText, { images: resolved.images });
          } catch {
            const fallback = resolved.imageReferences.join("\n");
            await session.prompt(fallback ? `${promptText}\n\n${fallback}` : promptText);
          }
          this.started = true;
        } else if (resolved.images.length > 0) {
          const fallback = resolved.imageReferences.join("\n");
          const note = "（提示：当前节点所用模型不支持直接视觉输入，上述连线图片已按单文件只读授权；如需看图请为该节点切换支持视觉的多模态模型。）";
          await session.prompt(`${promptText}\n\n${fallback}\n${note}`);
          this.started = true;
        } else {
          await session.prompt(promptText);
          this.started = true;
        }
      } catch (err) {
        this.governanceTurnFailed = true;
        if (this.opts.availability && activeQuotaCtx && !req.signal?.aborted) {
          const obs = this.opts.availability.observeError(activeQuotaCtx, err);
          probeResolved = true;
          if (obs.category === "shared_quota_exhausted") {
            const waitState = this.opts.availability
              .listStates()
              .find((s) => s.scopeId === obs.sharedQuotaScopeId);
            if (waitState) {
              return { content: "", error: formatQuotaWaitMessage(waitState) };
            }
          }
        }
        throw err;
      } finally {
        this.governanceTurnInFlight = false;
      }
      if (req.signal?.aborted) {
        this.governanceTurnFailed = true;
        if (acquiredProbeScopeId && !probeResolved) {
          this.opts.availability?.releaseRecoveryProbe(acquiredProbeScopeId);
          probeResolved = true;
        }
        return {
          content: "",
          error: "aborted",
          ...(this.events.usage.seen
            ? { cost: this.events.buildCost(Math.max(1, Date.now() - startedAt)) }
            : {}),
        };
      }

      // W21-4 / R4 P0-1：stopReason="error" / errorMessage 必须无条件 fail-loud 穿透。
      // W30：single_turn 模式捕获到 tool_calls 后主动中断第 2 轮推理，属于预期延迟交接，不视为错误。
      if (this.events.lastAssistantError !== undefined && !this.singleTurnDeferredAbort) {
        this.governanceTurnFailed = true;
        if (this.opts.availability && activeQuotaCtx) {
          const obs = this.opts.availability.observeError(activeQuotaCtx, this.events.lastAssistantError);
          probeResolved = true;
          if (obs.category === "shared_quota_exhausted") {
            const waitState = this.opts.availability
              .listStates()
              .find((s) => s.scopeId === obs.sharedQuotaScopeId);
            if (waitState) {
              return {
                content: "",
                error: this.guard.budgetStopReason
                  ? this.guard.budgetExhaustedError()
                  : formatQuotaWaitMessage(waitState),
                ...(this.events.usage.seen
                  ? { cost: this.events.buildCost(Math.max(1, Date.now() - startedAt)) }
                  : {}),
              };
            }
          }
        }
        return {
          content: "",
          error: this.guard.budgetStopReason
            ? this.guard.budgetExhaustedError()
            : this.events.lastAssistantError,
          ...(this.events.usage.seen
            ? { cost: this.events.buildCost(Math.max(1, Date.now() - startedAt)) }
            : {}),
        };
      }
      if (this.opts.availability && activeQuotaCtx) {
        this.opts.availability.recordSuccess(activeQuotaCtx);
        probeResolved = true;
      }
      const content = session.getLastAssistantText() ?? "";
      const hasStructuredOutput =
        this.sinks.plan.tasks !== undefined ||
        this.sinks.verdict.verdict !== undefined ||
        this.sinks.spec.spec !== undefined ||
        this.sinks.structured.data !== undefined;
      if (this.guard.budgetStopReason && content.trim() === "" && !hasStructuredOutput) {
        return {
          content: "",
          error: this.guard.budgetExhaustedError(),
          ...(this.events.usage.seen
            ? { cost: this.events.buildCost(Math.max(1, Date.now() - startedAt)) }
            : {}),
        };
      }
      if (
        content.trim() === "" &&
        !this.events.usage.seen &&
        this.events.completedOkTraceIds.length === 0 &&
        this.events.toolStarts.size === 0 &&
        this.singleTurnCapturedToolCalls.length === 0 &&
        !hasStructuredOutput
      ) {
        return { content: "", error: "model_empty_response" };
      }
      try {
        this.lastStats = session.getSessionStats();
      } catch {
        /* 统计是旁路核对，不阻断执行 */
      }

      return this.assembleTurnResult(req, content, hasStructuredOutput, startedAt);
    } catch (err) {
      this.governanceTurnFailed = true;
      const rawMessage = err instanceof Error ? err.message : String(err);
      const message = redactSecrets(rawMessage);
      const partial = this.events.pendingStreamText;
      if (this.guard.budgetStopReason) {
        return {
          content: partial,
          error: this.guard.budgetExhaustedError(),
          ...(this.events.usage.seen
            ? { cost: this.events.buildCost(Math.max(1, Date.now() - this.execStartedAt)) }
            : {}),
        };
      }
      if (this.guard.watchdogAborted) {
        const seconds = Math.round(Math.max(1000, this.guard.requestTimeoutMs ?? 0) / 1000);
        return { content: partial, error: `request_timeout: 单次模型请求超过 ${seconds}s 无响应，已取消` };
      }
      return { content: partial, error: req.signal?.aborted ? "aborted" : message };
    } finally {
      if (acquiredProbeScopeId && !probeResolved) {
        this.opts.availability?.releaseRecoveryProbe(acquiredProbeScopeId);
      }
      this.guard.clearRequestWatchdog();
      this.guard.clearBudgetWallClock();
      this.events.flushStreamBuffers();
      req.signal?.removeEventListener("abort", onAbort);
      this.opts.appGateway?.releaseAllForAgent(`${this.ctx.runId || "run"}:${this.node.uid}`);
      await this.endGovernance();
    }
  }

  async reset(): Promise<void> {
    this.governanceTurnFailed = true;
    await this.endGovernance();
    this.disposeGovernanceSession();
    this.guard.resetFull();
    this.started = false;
    this.freshNext = true;
    this.resetSinks();
    this.events.resetFull();
    this.lastStats = undefined;
    this.producedAttachments = [];
  }

  refresh(): void {
    this.session?.refreshContext?.();
  }

  dispose(): void {
    this.events.flushStreamBuffers();
    this.governanceTurnFailed = true;
    void this.endGovernance();
    this.disposeGovernanceSession();
    this.started = false;
  }

  // ── 内部 ──────────────────────────────────────────────────

  private composeTurnSystemPrompt(): string {
    let prompt = buildSystemPrompt(
      this.governance
        ? { ...this.node.config, commander: undefined }
        : this.commanderState
          ? { ...this.node.config, commander: this.commanderState }
          : this.node.config,
      this.currentBlackboard,
      this.governance ? { governance: true } : undefined,
    );
    if (this.governance) {
      // PERF-GOV-1：保留会话（governanceSessionKey != null）将每回合动态简报下沉至用户消息，
      // 保持 systemPrompt 字节级稳定，彻底消除跨回合 KV Prompt Cache 失效。
      prompt = `${prompt}\n\n${buildCommanderGovernancePrompt(
        this.governanceBrief,
        this.governanceSessionKey !== null ? { omitTaskBrief: true } : undefined,
      )}`;
    } else if (this.commanderState) {
      prompt = `${prompt}\n\n${commanderRuntimeContract(this.commanderState)}`;
      const commanderId = String(this.node.config.authority?.commanderId ?? "").trim();
      if (commanderId) {
        const reports = readCommanderReports(this.ctx.workspaceDir, commanderId, 8);
        if (reports.length > 0) {
          prompt = `${prompt}\n\n${formatCommanderReports(reports)}`;
        }
      }
    }
    const managedRun = this.ctx.managedRun === true;
    const effectiveKbAccess = resolveNodeKnowledgeAccessMode(
      this.node.config.knowledgeAccess?.knowledgeLibrary,
      this.node.config.toolMode,
      this.governance !== null || managedRun,
    );
    if (effectiveKbAccess !== "off" && this.opts.knowledgeLibrary) {
      const signpost =
        effectiveKbAccess === "readonly" ? GOVERNANCE_KNOWLEDGE_SIGNPOST : GLOBAL_KNOWLEDGE_LIBRARY_SIGNPOST;
      prompt = `${prompt}\n\n${signpost}`;
    }
    const effectiveVaultAccess = resolveNodeKnowledgeAccessMode(
      this.node.config.knowledgeAccess?.vault,
      this.node.config.toolMode,
      this.governance !== null || managedRun,
    );
    if (effectiveVaultAccess !== "off" && this.opts.vault) {
      const governanceWritableFolders = this.governance
        ? resolveGovernanceWritableCabinetFolders(this.node.config, this.opts.vault)
        : [];
      const vaultSignpost =
        governanceWritableFolders.length > 0
          ? scopedCabinetVaultSignpost(governanceWritableFolders)
          : effectiveVaultAccess === "readonly"
            ? READONLY_VAULT_SIGNPOST
            : GLOBAL_VAULT_SIGNPOST;
      prompt = `${prompt}\n\n${vaultSignpost}`;
    }
    if (!this.governance && !managedRun && this.node.config.toolMode !== "none" && this.opts.appSpecialists) {
      prompt = `${prompt}\n\n${APP_SPECIALIST_SIGNPOST}`;
    }
    return prompt;
  }

  private resetTurnState(): void {
    this.resetSinks();
    this.events.resetForTurn(this.governanceModelOverride?.model ?? this.node.config.model ?? "unknown");
    this.execStartedAt = Date.now();
    this.guard.resetForTurn();
    this.producedAttachments = [];
    this.singleTurnCapturedToolCalls.length = 0;
    this.singleTurnDeferredAbort = false;
  }

  private assembleTurnResult(
    req: NodeRequestV2,
    content: string,
    hasStructuredOutput: boolean,
    startedAt: number,
  ): NodeResultV2 {
    const result: NodeResultV2 = { content };
    const mergedAttachments: MediaAttachment[] = [];
    const seenAttachmentUris = new Set<string>();
    for (const att of [...(req.attachments ?? []), ...this.producedAttachments]) {
      if (att?.uri && !seenAttachmentUris.has(att.uri)) {
        seenAttachmentUris.add(att.uri);
        mergedAttachments.push(att);
      }
    }
    if (mergedAttachments.length > 0) result.attachments = mergedAttachments;
    const elapsedMs = Math.max(1, Date.now() - startedAt);
    if (this.events.usage.seen) {
      result.cost = this.events.buildCost(elapsedMs);
    } else if (content.trim().length > 0 || hasStructuredOutput || this.events.completedOkTraceIds.length > 0) {
      const structuredFallback =
        content ||
        safeJson({
          verdict: this.sinks.verdict.verdict,
          reason: this.sinks.verdict.reason,
          plan: this.sinks.plan.tasks,
          spec: this.sinks.spec.spec,
        });
      result.cost = this.buildEstimatedCost(
        elapsedMs,
        `${this.currentSystemPrompt}\n${req.input}`,
        structuredFallback,
      );
    }
    if (this.sinks.verdict.verdict !== undefined) result.verdict = this.sinks.verdict.verdict;
    if (this.sinks.verdict.route !== undefined) result.route = this.sinks.verdict.route;
    if (this.sinks.verdict.reason !== undefined) result.reason = this.sinks.verdict.reason;
    if (this.sinks.verdict.conditions !== undefined) {
      const latestOkTrace =
        this.events.completedOkTraceIds.length > 0
          ? this.events.completedOkTraceIds[this.events.completedOkTraceIds.length - 1]
          : undefined;
      result.conditions = this.sinks.verdict.conditions.map((c) => {
        const rawRef =
          typeof c.evidenceRef === "string" && c.evidenceRef.trim() !== "" ? c.evidenceRef.trim() : undefined;
        const mappedCall = rawRef ? this.events.callIdToTraceId.get(rawRef) : undefined;
        const isKnownTrace = rawRef !== undefined && this.events.knownTraceIds.has(rawRef);
        let resolvedRef: string | undefined;
        let evidenceNote = c.evidenceNote;
        if (mappedCall !== undefined) {
          resolvedRef = mappedCall;
        } else if (isKnownTrace) {
          resolvedRef = rawRef;
        } else {
          if (rawRef !== undefined && !evidenceNote) evidenceNote = rawRef;
          resolvedRef = c.met === true ? latestOkTrace : undefined;
        }
        return {
          criterion: c.criterion,
          met: c.met,
          ...(resolvedRef !== undefined ? { evidenceRef: resolvedRef } : {}),
          ...(evidenceNote !== undefined ? { evidenceNote } : {}),
        };
      });
    }
    if (this.sinks.plan.tasks !== undefined) result.plan = this.sinks.plan.tasks;
    if (this.sinks.spec.spec !== undefined) {
      result.spec = this.sinks.spec.spec as unknown as Record<string, unknown>;
    }
    if (this.sinks.structured.data !== undefined) {
      const data = this.sinks.structured.data;
      const serialized = typeof data === "string" ? data : safeJson(data);
      result.content = serialized;
      result.spec =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : { value: data };
    }
    const parsedPorts = parseAiPortOutputs(content, this.node.config.ports?.outputs);
    if (parsedPorts.portOutputs) {
      result.portOutputs = parsedPorts.portOutputs;
      if (result.verdict === undefined && parsedPorts.inferredVerdict) {
        result.verdict = parsedPorts.inferredVerdict;
        if (result.reason === undefined && parsedPorts.inferredReason) {
          result.reason = parsedPorts.inferredReason;
        }
      }
      if (result.route === undefined && parsedPorts.inferredRoute) {
        result.route = parsedPorts.inferredRoute;
      }
    }
    this.persistCommanderState(content);
    return applySingleTurnOutputAndState({
      nodeUid: this.nodeUid,
      entry: req.entry,
      config: this.node.config,
      rawInput: req.input,
      content,
      capturedToolCalls: this.singleTurnCapturedToolCalls,
      result,
    });
  }

  private persistCommanderState(content: string): void {
    if (this.node.config.authority?.role !== "commander" || this.governance !== null) return;
    const parsed = parseCommanderState(content);
    if (!parsed) return;
    const previous = this.commanderState;
    const next = settleCommanderState(mergeCommanderState(previous, parsed), previous);
    this.commanderState = next;
    writeCommanderState(this.sessionDir, next);
    const parentCommanderId = String(this.node.config.authority?.parentCommanderId ?? "").trim();
    const fromCommanderId = String(this.node.config.authority?.commanderId ?? "").trim();
    const payload = commanderReportPayload(next, parentCommanderId);
    if (payload && fromCommanderId) {
      appendCommanderReport(this.ctx.workspaceDir, {
        ...payload,
        fromCommanderId,
        graphId: this.ctx.graphId,
        createdAt: Date.now(),
      });
    }
  }

  private resetSinks(): void {
    this.sinks.verdict.verdict = undefined;
    this.sinks.verdict.route = undefined;
    this.sinks.verdict.reason = undefined;
    this.sinks.verdict.conditions = undefined;
    this.sinks.plan.tasks = undefined;
    this.sinks.spec.spec = undefined;
    this.sinks.structured.data = undefined;
  }

  private buildEstimatedCost(durationMs: number, promptText: string, outputText: string): CostMetrics {
    const inputTokens = Math.max(1, Math.ceil(Buffer.byteLength(promptText, "utf8") / 4));
    const outputTokens = Math.max(1, Math.ceil(Buffer.byteLength(outputText, "utf8") / 4));
    const modelObj = (this.activeModel ?? this.opts.model) as
      | { id?: string; cost?: { input?: number; output?: number } }
      | undefined;
    const inRate = finite(modelObj?.cost?.input);
    const outRate = finite(modelObj?.cost?.output);
    const estimatedUsd =
      inRate > 0 || outRate > 0 ? (inputTokens * inRate + outputTokens * outRate) / 1_000_000 : 0;
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens: 0,
      estimatedUsd,
      durationMs,
      model: modelObj?.id ?? this.events.usage.model,
      estimated: true,
    };
  }

  private createSandbox(cwd: string, req?: NodeRequestV2): PathSandbox {
    const grants = req?.mountGrants ?? this.node.config.mountGrants;
    const mounts = this.opts.resolveMountGrants?.(grants) ?? [];
    const allowedReadFiles = collectWiredAttachmentReadPaths(req, this.opts.resolveMountUri);
    const governanceReadonly = this.governance !== null;
    return new PathSandbox({
      cwd,
      mounts,
      ...(allowedReadFiles.length > 0 ? { allowedReadFiles } : {}),
      allowWrite: !governanceReadonly && !READONLY_MODES.has(this.node.config.toolMode),
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
    });
  }

  private async ensureSession(req: NodeRequestV2): Promise<PiSessionLike> {
    const mounts = this.opts.resolveMountGrants?.(req.mountGrants ?? this.node.config.mountGrants) ?? [];
    const allowedReadFiles = collectWiredAttachmentReadPaths(req, this.opts.resolveMountUri);
    const mountsKey = JSON.stringify({
      mounts,
      allowedReadFiles,
      materials: req.taskMaterials && taskMaterialIndex(req.taskMaterials),
    });
    const isSingleTurn = this.node.config.stepMode === "single_turn";
    if (!isSingleTurn && this.session && this.sessionCwd === req.cwd && this.sessionMountsKey === mountsKey) {
      this.guard.armRequestWatchdog();
      return this.session;
    }
    if (this.session) {
      this.disposeSession();
      this.started = false;
    }

    const sandbox = this.currentSandbox ?? this.createSandbox(req.cwd, req);
    const built = await this.buildTools(req, sandbox);
    const sandboxedBuiltins = createConfinedPiTools(req.cwd, built.tools, sandbox, {
      ...(this.opts.resolveMountUri ? { resolveMountUri: this.opts.resolveMountUri } : {}),
      ...(this.opts.getToolMetadataOverrides
        ? { globalToolOverrides: this.opts.getToolMetadataOverrides() }
        : {}),
      ...(this.node.config.toolPromptOverrides
        ? { nodeToolOverrides: this.node.config.toolPromptOverrides }
        : {}),
    });
    const rawBudgetedCustomTools = this.opts.sessionFactory
      ? [
          ...(this.opts.runBudget || isSingleTurn ? this.guard.guardBudgetTools(sandboxedBuiltins) : []),
          ...this.guard.guardBudgetTools(built.customTools),
        ]
      : [
          ...this.guard.guardBudgetTools(sandboxedBuiltins),
          ...this.guard.guardBudgetTools(built.customTools),
        ];
    const budgetedCustomTools =
      this.node.config.stepMode === "single_turn"
        ? wrapToolsForSingleTurnCapture(rawBudgetedCustomTools, this.singleTurnCapturedToolCalls, () => {
            this.singleTurnDeferredAbort = true;
          })
        : rawBudgetedCustomTools;
    const resourceLoader = loaderFor(() => this.currentSystemPrompt);
    const sessionManager =
      this.governance !== null || isSingleTurn
        ? SessionManager.inMemory(this.ctx.workspaceDir)
        : this.persistent
          ? this.freshNext
            ? SessionManager.create(this.ctx.workspaceDir, this.sessionDir)
            : SessionManager.continueRecent(this.ctx.workspaceDir, this.sessionDir)
          : SessionManager.inMemory(this.ctx.workspaceDir);

    const model = this.resolveActiveModel();
    this.activeModel = model;
    const args: PiSessionCreateArgs = {
      cwd: req.cwd,
      sessionDir: this.sessionDir,
      workspaceDir: this.ctx.workspaceDir,
      graphId: this.ctx.graphId,
      branchId: this.ctx.branchId,
      nodeUid: this.node.uid,
      resourceLoader,
      tools: built.tools,
      customTools: budgetedCustomTools,
      ...(model ? { model } : {}),
      ...(this.governanceModelOverride ? { modelOverride: this.governanceModelOverride } : {}),
      ...(this.opts.agentDir ? { agentDir: this.opts.agentDir } : {}),
      ...(this.opts.modelRuntime ? { modelRuntime: this.opts.modelRuntime } : {}),
      ...(this.node.config.thinkingLevel ? { thinkingLevel: this.node.config.thinkingLevel } : {}),
      persistent: this.persistent,
      fresh: this.freshNext,
      sessionManager,
    };

    let session: PiSessionLike;
    try {
      if (this.opts.sessionFactory) {
        session = await this.opts.sessionFactory(args);
      } else {
        if (!this.opts.agentDir) throw new Error("PiNodeExecutorV2 缺少 agentDir");
        const created = await createAgentSession({
          cwd: req.cwd,
          agentDir: this.opts.agentDir,
          ...(this.opts.modelRuntime ? { modelRuntime: this.opts.modelRuntime } : {}),
          ...(model ? { model } : {}),
          thinkingLevel: this.node.config.thinkingLevel ?? "off",
          resourceLoader,
          sessionManager,
          noTools: "builtin",
          tools: built.tools,
          customTools: budgetedCustomTools,
        });
        session = created.session as unknown as PiSessionLike;
      }
    } catch (err) {
      this.disposeSession();
      throw err;
    }

    this.session = session;
    this.sessionCwd = req.cwd;
    this.sessionMountsKey = mountsKey;
    this.freshNext = false;
    this.sinks = built.sinks;
    this.unsubscribe = session.subscribe((event) => {
      const evType =
        event && typeof event === "object" ? (event as { type?: unknown }).type : undefined;
      if (isSingleTurn && (evType === "tool_execution_start" || evType === "tool_execution_end")) {
        // single_turn 仅捕获 tool_calls 交由下游 ToolNode 真实执行，不向外发出虚假工具执行事件
        return;
      }
      this.events.onSessionEvent(event);
      if (isSingleTurn && this.singleTurnDeferredAbort && evType === "turn_start") {
        void session.abort?.();
      }
    });
    this.guard.armRequestWatchdog();
    return session;
  }

  private quotaContextFor(model?: Model<any>): QuotaContext | undefined {
    const providerId =
      (this.governance !== null ? this.governanceModelOverride?.provider?.trim() : undefined) ||
      (typeof model?.provider === "string" && model.provider.trim() ? model.provider.trim() : undefined) ||
      this.node.config.provider?.trim();
    if (!providerId) return undefined;
    const modelId =
      (this.governance !== null ? this.governanceModelOverride?.model?.trim() : undefined) ||
      (typeof model?.id === "string" && model.id.trim() ? model.id.trim() : undefined) ||
      this.node.config.model?.trim();
    return {
      providerId,
      ...(modelId ? { modelId } : {}),
      ...(this.opts.accountId ? { accountId: this.opts.accountId } : {}),
      ...(this.opts.credentialFingerprint ? { credentialFingerprint: this.opts.credentialFingerprint } : {}),
    };
  }

  /** G22：治理回合模型覆盖解析；覆盖无法解析时 fail-loud。 */
  private resolveActiveModel(): Model<any> | undefined {
    return resolveActiveModelWithGovernanceOverride({
      baseModel: this.opts.model,
      maxTokens: this.node.config.maxTokens,
      override: this.governance !== null ? this.governanceModelOverride : undefined,
      modelRuntime: this.opts.modelRuntime,
      hasSessionFactory: this.opts.sessionFactory !== undefined,
    });
  }

  private recordProducedAttachment(att: MediaAttachment): void {
    if (!att?.uri) return;
    if (this.producedAttachments.some((existing) => existing.uri === att.uri)) return;
    this.producedAttachments.push(att);
  }

  private async buildTools(req: NodeRequestV2, sandbox: PathSandbox): Promise<BuiltTools> {
    const activeGovernance =
      this.governance && this.governanceSessionKey !== null
        ? wrapRetainedGovernanceToolset(this.governance, () => this.governance)
        : this.governance;
    return buildNodeToolsViaPipeline({
      node: this.node,
      ctx: this.ctx,
      opts: this.opts,
      req,
      sandbox,
      getActiveSandbox: () => this.currentSandbox ?? sandbox,
      currentCwd: this.currentCwd,
      currentHooks: this.currentHooks,
      currentBlackboard: this.currentBlackboard,
      governance: activeGovernance,
      onProducedAttachment: (att) => this.recordProducedAttachment(att),
      onMcpDispose: (dispose) => {
        this.mcpDispose = dispose;
      },
    });
  }

  private async endGovernance(): Promise<void> {
    this.guard.clearGovernanceWatchdog();
    this.governanceTurnInFlight = false;
    this.governanceModelOverride = undefined;
    this.activeModel = undefined;
    this.governanceBrief = undefined;
    const active = this.governance;
    const shouldRetain = this.governanceSessionKey !== null && !this.governanceTurnFailed;
    if (!active) {
      if (!shouldRetain && this.governanceSessionKey !== null) {
        this.disposeGovernanceSession();
      }
      return;
    }
    this.governance = null;
    try {
      await active.close();
    } catch {
      // 宿主释放失败不能覆盖回合结果；非保留会话仍必须丢弃。
    } finally {
      if (!shouldRetain) {
        this.disposeGovernanceSession();
      }
    }
  }

  private disposeSession(): void {
    try {
      this.unsubscribe?.();
    } catch {
      /* ignore */
    }
    this.unsubscribe = null;
    if (this.mcpDispose) {
      const disposeMcp = this.mcpDispose;
      this.mcpDispose = null;
      void disposeMcp().catch(() => undefined);
    }
    try {
      this.session?.dispose();
    } catch {
      /* ignore */
    }
    this.session = null;
    this.sessionCwd = null;
    this.sessionMountsKey = "";
    this.events.toolStarts.clear();
  }
}
