/**
 * @calcite/copilot —— 多轮持久化流式 AssistantService（W5-2 · U06 单元化门面与核心编排）。
 *
 * 100% 保留：
 * - F-01 AssistantAvailabilityPort 配额熔断门控钩子；
 * - G17/G18/G22 治理绑定、用户对话优先与会话额度预留/结算/转记；
 * - 选区包校验、幂等去重、视觉能力探针、cropOnly 隐私隔离；
 * - F-03 轻量级增量决策简报公开出口（./core/incremental-brief.ts）。
 */
import { randomUUID } from "node:crypto";
import {
  buildSelectionTurnInput,
  canonicalDeepEqual,
  isReadOnlySelectionTurn,
  ModelNotConfiguredError,
  ResourceNotFoundError,
  stripSelectionBlobs,
  summarizeSelectionForHistory,
  type CalciteUiArtifact,
  type CopilotProposal,
  type Governance as G,
  type SelectionBundle,
  type SelectionImagePayload,
} from "@calcite/contract";
import { type GraphPackageStore } from "@calcite/graph";
import { PrefabRegistry } from "@calcite/prefab";
import { buildAssistantGraphDigest, formatDiagnostics } from "./context.ts";
import { setToolDepsVisionCapability } from "./tools/media-and-selection.tools.ts";
import { WORKSPACE_GRAPH_ONLY_TOOLS } from "./tools/tool-helpers.ts";
import { finalizeGoalLoopIfActive, prepareSlashAndGoalTurn } from "./commands/service-turn-hook.ts";
import {
  ASSISTANT_WRITE_OR_EXEC_TOOLS,
  assertAssistantToolAllowlist,
  buildAssistantTools,
  CopilotSecurityError,
  detectAutoActivatedToolGroups,
  InMemoryProposalSink,
  partitionAssistantToolsByGroup,
  type AssistantClarification,
  type AssistantClarificationSink,
  type AssistantInspectPorts,
  type AssistantPermissionTier,
  type AssistantToolDeps,
  type AssistantToolGroupId,
  type AssistantToolGroupMode,
  type AssistantToolName,
} from "./tools.ts";
import { activateAssistantToolGroups } from "./core/tool-group-activation.ts";
import {
  GOVERNANCE_TURN_ASSISTANT_TOOL_ALLOWLIST,
  assertAssistantGovernanceAllowlist,
  buildAssistantGovernanceTools,
  readGovernanceView,
  renderGovernanceTurnPrompt,
  scopeGovernanceView,
  type AssistantGovernanceActiveRoot,
  type AssistantGovernanceClaim,
  type AssistantGovernanceHost,
} from "./governance-tools.ts";
import {
  AssistantStore,
  WORKSPACE_ASSISTANT_GRAPH_ID,
  type AssistantContextSettings,
  type AssistantMessage,
  type AssistantPart,
  type AssistantPinnedContextItem,
  type AssistantThreadSummary,
} from "./assistant-store.ts";
import {
  applyCompactContext,
  buildContextOverview,
  composeCustomPromptLayers,
  extractServerUiArtifactFromToolResult,
  resolveReadonlyForegroundPersonaOverlay,
  runDraftField,
  runForegroundExternalCliTurn,
  type AssistantContextOverview,
} from "./core/context-and-foreground.ts";
import {
  extractAssistantMessageError,
  normalizeCopilotThinkingLevel,
  type CopilotSession,
  type CopilotThinkingLevel,
  type SessionRunner,
} from "./service.ts";
import type {
  AppliedOutcome,
  AssistantAttachmentRef,
  AssistantAvailabilityPort,
  AssistantContextRef,
  AssistantGovernanceConfig,
  AssistantGovernanceStatus,
  AssistantGovernanceTurn,
  AssistantModelCallBudget,
  AssistantSendOptions,
  AssistantServiceOptions,
  AssistantStreamEvent,
  AssistantTurnUsage,
  GovernanceBinding,
  IdeEditorContext,
  IdeEditorDiagnostic,
} from "./core/assistant-types.ts";
import {
  formatQuotaBlockedMessage,
  normalizeModelOverride,
  redactAssistantError,
  resolveAvailabilityContext,
} from "./core/permission-tiers.ts";
import {
  actualMicrosForUsage,
  buildDeterministicRollingSummary,
  buildStructuredHistoryMessages,
  DEFAULT_KEEP_RECENT_HISTORY_MESSAGES,
  DEFAULT_MAX_RECENT_HISTORY_MESSAGES,
  isRecord,
  materializeOpenUiParts,
  readAppliedOutcome,
  readAppliedVersion,
  renderAssistantSystemPrompt,
  renderAssistantTurnEnvelope,
  renderGovernanceBindingPrompt,
  renderVerifiedCosts,
  safeStringify,
  summarizeToolResult,
  unwrapToolResult,
  usageFromSessionEvent,
} from "./core/prompt-composer.ts";
import { deferGovernanceClaim, hasGovernanceWork } from "./core/governance-binding.ts";
import {
  backfillCrossTurnProposalApplied,
  mapAssistantSessionEvent,
  prepareSelectionAndContent,
  validateProposalAgainstStore,
} from "./core/session-turn-runner.ts";

export type {
  AppliedOutcome,
  AssistantAttachmentRef,
  AssistantAvailabilityPort,
  AssistantContextRef,
  AssistantGovernanceConfig,
  AssistantGovernanceStatus,
  AssistantGovernanceTurn,
  AssistantModelCallBudget,
  AssistantSendOptions,
  AssistantServiceOptions,
  AssistantStreamEvent,
  AssistantTurnUsage,
  IdeEditorContext,
  IdeEditorDiagnostic,
};
export {
  materializeOpenUiParts,
  readAppliedOutcome,
  readAppliedVersion,
  renderAssistantSystemPrompt,
  renderAssistantTurnEnvelope,
  renderGovernanceBindingPrompt,
  summarizeToolResult,
  buildDeterministicRollingSummary,
  buildStructuredHistoryMessages,
};
export {
  buildBriefScopeKey,
  buildIncrementalDecisionBrief,
  type IncrementalBriefChange,
  type IncrementalBriefEvidenceRef,
  type IncrementalBriefInput,
  type IncrementalBriefPendingItem,
  type IncrementalBriefScope,
  type IncrementalDecisionBrief,
} from "./core/incremental-brief.ts";

export class AssistantService {
  private readonly workspaceDir: string;
  private readonly store: AssistantStore;
  private readonly graphStore: GraphPackageStore;
  private readonly prefabs: PrefabRegistry;
  private readonly runner: SessionRunner;
  private readonly inspect?: AssistantInspectPorts;
  private readonly secretVault?: import("./vault/index.ts").AssistantSecretVaultStore;
  private readonly assistantMemory?: import("./vault/index.ts").AssistantMemoryStore;
  private readonly publish?: (threadId: string, ev: AssistantStreamEvent) => void;
  private readonly now: () => number;
  private readonly maxRounds: number;
  private readonly defaultModelOverride?: { provider?: string; model?: string };
  private readonly defaultThinkingLevel?: CopilotThinkingLevel;
  private readonly maxRecentHistoryMessages: number;
  private readonly keepRecentHistoryMessages: number;
  private readonly defaultToolGroupMode: AssistantToolGroupMode;
  private readonly threadActivatedGroups = new Map<string, Set<AssistantToolGroupId>>();
  private readonly sessions = new Map<string, CopilotSession>();
  private readonly aborts = new Map<string, AbortController>();
  private readonly turnTails = new Map<string, Promise<void>>();
  private readonly pendingLocks = new Map<string, number>();
  private readonly turnKinds = new Map<string, "user" | "governance">();
  private readonly governanceConfig?: AssistantGovernanceConfig;
  private readonly governance = new Map<string, GovernanceBinding>();
  private readonly governancePending = new Map<string, Promise<void>>();
  private readonly governanceRootStarts = new Map<string, number>();
  private readonly threadModelOverrides = new Map<string, { provider?: string; model?: string }>();
  private readonly modelCalls?: AssistantModelCallBudget;
  private readonly sessionAllowanceMicros?: number;
  private readonly sessionRates?: { input: number; output: number };
  private readonly sessionMaxOutputTokens: number;
  private readonly availability?: AssistantAvailabilityPort;
  private readonly resolveQuotaContext?: AssistantServiceOptions["resolveQuotaContext"];
  private readonly sessionTransferred = new Set<string>();
  private readonly inFlightRequests = new Map<string, { turnId: string; requestDigest: string }>();
  private turnCounter = 0;
  private proposalCounter = 0;

  constructor(opts: AssistantServiceOptions) {
    this.workspaceDir = opts.workspaceDir;
    this.store = new AssistantStore(opts.workspaceDir);
    this.graphStore = opts.store;
    this.prefabs = opts.prefabs;
    const runner = opts.sessionRunner ?? opts.runner;
    if (!runner) throw new Error("AssistantService 需要 sessionRunner");
    this.runner = runner;
    this.inspect = opts.inspect;
    this.secretVault = opts.secretVault ?? opts.inspect?.secretVault;
    this.assistantMemory = opts.assistantMemory ?? opts.inspect?.assistantMemory;
    this.publish = opts.publish;
    this.now = opts.now ?? (() => Date.now());
    this.maxRounds = Math.max(1, Math.min(4, opts.maxRounds ?? 2));
    this.defaultModelOverride = normalizeModelOverride(opts.modelOverride);
    this.defaultThinkingLevel = normalizeCopilotThinkingLevel(opts.thinkingLevel);
    this.maxRecentHistoryMessages = Math.max(
      4,
      Math.min(100, Math.floor(opts.maxRecentHistoryMessages ?? DEFAULT_MAX_RECENT_HISTORY_MESSAGES)),
    );
    this.keepRecentHistoryMessages = Math.max(
      2,
      Math.min(
        this.maxRecentHistoryMessages,
        Math.floor(opts.keepRecentHistoryMessages ?? DEFAULT_KEEP_RECENT_HISTORY_MESSAGES),
      ),
    );
    this.defaultToolGroupMode = opts.toolGroupMode ?? "progressive";
    this.governanceConfig = opts.governance;
    this.modelCalls = opts.modelCalls;
    this.sessionAllowanceMicros = opts.sessionAllowanceMicros;
    this.sessionRates = opts.modelRates;
    this.sessionMaxOutputTokens = Math.max(1, Math.min(16_384, opts.maxOutputTokens ?? 4_096));
    this.availability = opts.availability;
    this.resolveQuotaContext = opts.resolveQuotaContext;
  }

  // ── 线程 ──
  listThreads(graphId: string): AssistantThreadSummary[] { return this.store.listThreads(graphId); }
  createThread(graphId: string, title?: string): AssistantThreadSummary { return this.store.createThread(graphId, title); }
  getThread(graphId: string, threadId: string) { return this.store.getThread(graphId, threadId); }
  getSelectionImage(graphId: string, threadId: string, messageId: string, digest: string): SelectionImagePayload {
    return this.store.readSelectionImage(graphId, threadId, messageId, digest);
  }
  resolveThreadGraphId(threadId: string, preferredGraphId?: string): string | undefined {
    return this.store.resolveThreadGraphId(threadId, preferredGraphId);
  }

  // ── 治理绑定（G17） ──
  isGovernanceBound(threadId: string): boolean { return this.governance.has(threadId); }
  private transferSessionBudget(threadId: string, orderId: string, turnMicros: number): void {
    if (this.modelCalls === undefined || this.sessionAllowanceMicros === undefined) return;
    const entryId = `session-transfer/${orderId}`;
    if (this.sessionTransferred.has(entryId)) return;
    const micros = Number.isSafeInteger(turnMicros) && turnMicros > 0 ? turnMicros : 0;
    if (this.modelCalls.transferSession(entryId, `session/${threadId}`, orderId, micros, this.now())) {
      this.sessionTransferred.add(entryId);
    }
  }
  threadModelOverride(threadId: string): { provider?: string; model?: string } | undefined {
    const own = this.threadModelOverrides.get(threadId);
    if (own !== undefined) return { ...own };
    return this.defaultModelOverride ? { ...this.defaultModelOverride } : undefined;
  }
  governanceStatus(threadId: string): AssistantGovernanceStatus {
    const binding = this.governance.get(threadId);
    return { bound: binding !== undefined, running: binding?.running === true, ...(binding?.lastError !== undefined ? { lastError: binding.lastError } : {}) };
  }
  isThreadBusy(threadId: string): boolean {
    return this.turnTails.has(threadId) || this.aborts.has(threadId) || this.turnKinds.get(threadId) === "user";
  }
  private reserveGovernanceRootStart(threadId: string): void {
    const max = Math.max(1, Math.min(64, this.governanceConfig?.maxRootsPerThread ?? 8));
    const used = this.governanceRootStarts.get(threadId) ?? 0;
    if (used >= max) throw new Error(`每线程根任务配额已用尽（${used}/${max}）；请先在治理视图中处理现有根任务`);
    this.governanceRootStarts.set(threadId, used + 1);
  }
  bindGovernance(threadId: string, host: AssistantGovernanceHost): void {
    const rootGraphId = host.domain?.rootGraphId;
    if (!rootGraphId) throw new Error("治理宿主缺少 domain.rootGraphId，无法校验会话所属图");
    const resolved = this.store.resolveThreadGraphId(threadId, rootGraphId);
    if (!resolved) throw new ResourceNotFoundError("thread", threadId);
    if (resolved !== rootGraphId) throw new Error(`治理绑定域与会话所属图不一致：thread ${threadId} 属于 ${resolved}，绑定请求为 ${rootGraphId}`);
    this.bindGovernanceInternal(threadId, host);
  }
  async ensureGovernance(threadId: string, graphId: string, branchId: string): Promise<boolean> {
    if (!this.governanceConfig) return false;
    const resolved = this.store.resolveThreadGraphId(threadId, graphId);
    if (!resolved || !this.store.getThread(resolved, threadId)) throw new ResourceNotFoundError("thread", threadId);
    const domain: G.Domain = { rootGraphId: resolved, branchId: typeof branchId === "string" && branchId.trim() ? branchId.trim() : "main" };
    const existing = this.governance.get(threadId);
    if (existing) {
      if (canonicalDeepEqual(existing.domain, domain)) return true;
      await this.unbindGovernance(threadId);
    }
    const pending = this.governancePending.get(threadId);
    if (pending) {
      await pending.catch(() => undefined);
      const afterPending = this.governance.get(threadId);
      if (afterPending) {
        if (canonicalDeepEqual(afterPending.domain, domain)) return true;
        await this.unbindGovernance(threadId);
      }
    }
    let task!: Promise<void>;
    task = (async () => {
      const host = await this.governanceConfig!.host({ threadId, domain });
      if (!canonicalDeepEqual(host.domain, domain)) {
        throw new Error(`治理宿主返回的域与请求不一致：请求 ${domain.rootGraphId}/${domain.branchId}，实际 ${host.domain.rootGraphId}/${host.domain.branchId}`);
      }
      if (this.governance.get(threadId)) return;
      this.bindGovernanceInternal(threadId, host);
    })().finally(() => {
      if (this.governancePending.get(threadId) === task) this.governancePending.delete(threadId);
    });
    this.governancePending.set(threadId, task);
    await task;
    return this.governance.has(threadId);
  }
  async unbindGovernance(threadId: string): Promise<void> {
    const binding = this.governance.get(threadId);
    if (!binding) return;
    binding.generation++;
    this.governance.delete(threadId);
    if (this.turnKinds.get(threadId) === "governance") await this.abortTurn(threadId).catch(() => undefined);
  }
  async disposeGovernance(): Promise<void> {
    for (const threadId of [...this.governance.keys()]) await this.unbindGovernance(threadId);
  }
  requestGovernanceTurn(threadId: string): boolean {
    const binding = this.governance.get(threadId);
    if (!binding) return false;
    binding.requested = true;
    void this.startGovernancePump(threadId, binding);
    return true;
  }
  async drainGovernance(threadId: string): Promise<void> {
    for (let round = 0; round < 16; round++) {
      const binding = this.governance.get(threadId);
      if (!binding) return;
      if (binding.running) { await binding.current?.catch(() => undefined); continue; }
      if (!binding.requested && !binding.rerun) return;
      binding.requested = true;
      await this.startGovernancePump(threadId, binding).catch(() => undefined);
      const after = this.governance.get(threadId);
      if (!after || (!after.running && !after.rerun && !after.requested)) return;
    }
  }
  private bindGovernanceInternal(threadId: string, host: AssistantGovernanceHost): void {
    const prior = this.governance.get(threadId);
    if (prior) prior.generation++;
    const maxTurns = Math.max(1, Math.min(16, this.governanceConfig?.maxTurnsPerWake ?? 6));
    this.governance.set(threadId, { host, domain: host.domain, generation: 0, running: false, rerun: false, requested: false, maxTurns });
  }
  private startGovernancePump(threadId: string, binding: GovernanceBinding): Promise<void> {
    if (binding.running) { binding.rerun = true; return binding.current ?? Promise.resolve(); }
    binding.running = true;
    const run = this.pumpGovernance(threadId, binding).finally(() => {
      binding.running = false;
      binding.current = undefined;
      if (binding.rerun && this.governance.get(threadId) === binding) {
        binding.rerun = false;
        binding.requested = true;
        void this.startGovernancePump(threadId, binding);
      }
    });
    binding.current = run;
    return run;
  }
  private async pumpGovernance(threadId: string, binding: GovernanceBinding): Promise<void> {
    const generation = binding.generation;
    let turns = 0;
    let rounds = 0;
    try {
      while (turns < binding.maxTurns && rounds < binding.maxTurns * 4 && binding.generation === generation) {
        if (!binding.requested) break;
        binding.requested = false;
        if (this.isThreadBusy(threadId)) { binding.requested = true; break; }
        if (!(await hasGovernanceWork(binding))) break;
        if (binding.generation !== generation) break;
        rounds++;
        const result = await binding.host.dispatch(async (claim) => {
          if (binding.generation !== generation) throw new Error("治理绑定已解除");
          if (!canonicalDeepEqual(claim.ctx.actor, binding.host.endpoint)) throw new Error("治理回合身份与绑定会话不符");
          await this.runGovernanceClaim(threadId, binding, claim, generation);
        });
        if (result.claimed === 0) break;
        turns += result.handled;
        if (turns >= binding.maxTurns) break;
        binding.requested = true;
      }
    } catch (err) {
      binding.lastError = err instanceof Error ? err.message : String(err);
    }
  }
  private async runGovernanceClaim(threadId: string, binding: GovernanceBinding, claim: AssistantGovernanceClaim, generation: number): Promise<void> {
    if (this.isThreadBusy(threadId)) { deferGovernanceClaim(claim, "用户对话优先，治理回合延后"); return; }
    const full = await readGovernanceView(binding.host);
    const scoped = scopeGovernanceView(full, binding.host.endpoint);
    const prompt = renderGovernanceTurnPrompt({ endpoint: binding.host.endpoint, claim, view: scoped }) + renderVerifiedCosts(full, scoped);
    const timeout = claim.turnBudgetMs !== undefined ? Math.max(1_000, claim.turnBudgetMs) : Math.max(1_000, Math.min(55_000, this.governanceConfig?.turnTimeoutMs ?? 45_000));
    const modelOverride = claim.modelOverride ?? this.threadModelOverride(threadId);
    if (modelOverride !== undefined) claim.modelOverride = { ...modelOverride };
    const result = await this.sendMessage(binding.domain.rootGraphId, threadId, prompt, {
      governanceTurn: { claim },
      governanceTools: "auto",
      directWrites: "deny",
      permissionTier: "copilot",
      governanceTimeoutMs: timeout,
      ...(modelOverride !== undefined ? { modelOverride } : {}),
      onGovernanceTimeout: () => {
        if (claim.meter !== undefined) { claim.meter.cancelSource = "turn-timeout"; claim.meter.yielded = true; }
      },
    });
    if (result.usage !== undefined && claim.meter !== undefined) {
      claim.meter.usage = { ...result.usage };
      if (typeof result.usage.estimatedUsd === "number" && result.usage.estimatedUsd > 0) {
        claim.meter.actualMicros = Math.ceil(result.usage.estimatedUsd * 1e6);
      }
    }
    if (result.skipped) {
      if (claim.meter?.cancelSource === "turn-timeout") throw new Error("治理回合到达时限，已从已提交结果让出");
      deferGovernanceClaim(claim, "用户对话优先，治理回合延后");
      return;
    }
    if (result.message?.error) throw new Error(`治理回合失败：${result.message.error}`);
    if (binding.generation !== generation) return;
  }
  async handleGovernanceTurn(threadId: string, claim: AssistantGovernanceClaim): Promise<void> {
    const binding = this.governance.get(threadId);
    if (!binding) throw new Error("治理回合所属线程未绑定");
    if (!canonicalDeepEqual(claim.ctx.actor, binding.host.endpoint)) throw new Error("治理回合身份与绑定会话不符");
    await this.runGovernanceClaim(threadId, binding, claim, binding.generation);
  }
  markProposalApplied(
    graphId: string,
    threadId: string,
    input: { proposalId: string; version?: number; fromVersion?: number; minor?: boolean },
  ): { ok: true; changed: boolean } | Promise<{ ok: true; changed: boolean }> {
    if (this.turnTails.has(threadId) || (this.pendingLocks.get(threadId) ?? 0) > 0) {
      return this.withLockedStore(threadId, () => this.store.markProposalApplied(graphId, threadId, input));
    }
    return this.store.markProposalApplied(graphId, threadId, input);
  }
  async renameThread(graphId: string, threadId: string, title: string): Promise<AssistantThreadSummary> {
    const resolvedGraphId = this.store.resolveThreadGraphId(threadId, graphId) ?? graphId;
    return this.withLockedStore(threadId, () => this.store.renameThread(resolvedGraphId, threadId, title));
  }
  async deleteThread(graphId: string, threadId: string): Promise<void> {
    await this.unbindGovernance(threadId);
    if (this.aborts.has(threadId)) await this.abortTurn(threadId);
    const pendingTurn = this.turnTails.get(threadId);
    if (pendingTurn) await pendingTurn.catch(() => undefined);
    await this.withLockedStore(threadId, () => { this.store.deleteThread(graphId, threadId); });
  }

  // ── 流式对话 ──
  async sendMessage(
    graphId: string,
    threadId: string,
    content: string,
    opts: AssistantSendOptions = {},
  ): Promise<{
    turnId: string;
    threadId: string;
    message?: AssistantMessage;
    skipped?: boolean;
    deduped?: boolean;
    inProgress?: boolean;
    usage?: AssistantTurnUsage;
  }> {
    const initialThread = this.store.getThread(graphId, threadId);
    if (!initialThread) throw new ResourceNotFoundError("thread", threadId);

    const effectiveModelOverride = normalizeModelOverride(opts.modelOverride) ?? this.defaultModelOverride;
    if (effectiveModelOverride !== undefined) this.threadModelOverrides.set(threadId, effectiveModelOverride);

    const prepared = await prepareSelectionAndContent({
      graphId,
      threadId,
      content,
      branchId: opts.branchId,
      permissionTier: opts.permissionTier,
      modelOverride: effectiveModelOverride,
      attachments: opts.attachments,
      contextRefs: opts.contextRefs,
      selectionBundle: opts.selectionBundle,
      initialMessages: initialThread.messages,
      store: this.store,
      runner: this.runner,
      inFlightRequests: this.inFlightRequests,
    });
    if (prepared.earlyReturn) return prepared.earlyReturn;
    const { validatedBundle, effectiveContent, contentDerivedFromInstructions, requestKey, requestDigest } = prepared;

    const governanceTurn = opts.governanceTurn;
    const pendingTransferOrders: string[] = [];
    let turnSpentMicros = 0;
    if (governanceTurn && this.isThreadBusy(threadId)) return { turnId: "", threadId, skipped: true };

    const turnId = `turn-${this.now().toString(36)}-${(this.turnCounter++).toString(36)}`;
    if (requestKey && requestDigest) this.inFlightRequests.set(requestKey, { turnId, requestDigest });

    const prevTurn = this.turnTails.get(threadId);
    let releaseTurn!: () => void;
    const myTurn = new Promise<void>((resolve) => { releaseTurn = resolve; });
    this.turnTails.set(threadId, myTurn);
    this.turnKinds.set(threadId, governanceTurn ? "governance" : "user");
    let governanceTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      if (prevTurn) { await this.abortTurn(threadId); await prevTurn.catch(() => undefined); }
      else if (this.aborts.has(threadId)) await this.abortTurn(threadId);

      const thread = this.store.getThread(graphId, threadId);
      if (!thread) throw new ResourceNotFoundError("thread", threadId);

      const abort = new AbortController();
      this.aborts.set(threadId, abort);
      this.emit(threadId, { type: "assistant_turn_start", threadId, turnId }, opts.onEvent);
      governanceTimer = governanceTurn && opts.governanceTimeoutMs !== undefined
        ? setTimeout(() => { try { opts.onGovernanceTimeout?.(); } finally { void this.abortTurn(threadId); } }, Math.max(1000, opts.governanceTimeoutMs))
        : undefined;
      governanceTimer?.unref?.();

      const secretCapture =
        !governanceTurn && this.secretVault
          ? this.secretVault.captureAndRedactMessage(effectiveContent)
          : { redactedText: effectiveContent, captured: [] };
      const safeContent = secretCapture.redactedText;
      const capturedSecrets = secretCapture.captured;
      if (capturedSecrets.length > 0) {
        this.emit(
          threadId,
          { type: "assistant_secrets_captured", threadId, turnId, capturedSecrets },
          opts.onEvent,
        );
      }

      const builtSelection = validatedBundle
        ? buildSelectionTurnInput(safeContent, validatedBundle, { contentDerivedFromInstructions })
        : undefined;
      const visionDelivery: AssistantMessage["visionDelivery"] = !validatedBundle
        ? undefined
        : validatedBundle.delivery === "textOnly"
          ? "textOnly"
          : builtSelection && builtSelection.images.length > 0 ? "requested" : "none";

      const userMsg: AssistantMessage = {
        id: `m-${turnId}-u`,
        role: "user",
        content: safeContent,
        createdAt: this.now(),
        ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
        ...(capturedSecrets.length > 0 ? { capturedSecrets } : {}),
        ...(validatedBundle ? { selection: stripSelectionBlobs(validatedBundle), requestId: validatedBundle.requestId, ...(requestDigest ? { requestDigest } : {}), turnId, ...(visionDelivery ? { visionDelivery } : {}) } : {}),
      };
      await this.withLockedStore(threadId, () => {
        const newlyWritten = validatedBundle ? this.store.commitSelectionImages(graphId, threadId, validatedBundle) : [];
        try { this.store.appendMessage(graphId, threadId, userMsg); }
        catch (err) { this.store.cleanupUnreferencedSelectionImages(graphId, threadId, newlyWritten); throw err; }
      });

      if (abort.signal.aborted) {
        if (this.aborts.get(threadId) === abort) this.aborts.delete(threadId);
        return { turnId, threadId };
      }

      const sink = new InMemoryProposalSink();
      let clarification: AssistantClarification | undefined;
      const clarificationSink: AssistantClarificationSink = { submit: (value) => { clarification = value; } };
      const selectionReadOnly = validatedBundle !== undefined && isReadOnlySelectionTurn(validatedBundle);
      const permissionTier: AssistantPermissionTier = selectionReadOnly ? "readonly" : (opts.permissionTier ?? "copilot");
      const requestedBranchId = typeof opts.branchId === "string" && opts.branchId.trim() ? opts.branchId.trim() : "main";
      const isWorkspaceOnly = graphId === WORKSPACE_ASSISTANT_GRAPH_ID;
      const effectiveGovernanceTools = selectionReadOnly || isWorkspaceOnly ? "none" : opts.governanceTools;
      if (!isWorkspaceOnly && !governanceTurn && effectiveGovernanceTools !== "none" && this.governanceConfig !== undefined && (permissionTier === "autorder" || this.governance.has(threadId))) {
        await this.ensureGovernance(threadId, graphId, requestedBranchId);
      }
      const governanceBinding = this.governance.get(threadId);
      const governanceActive = governanceBinding !== undefined && effectiveGovernanceTools !== "none";
      const denyDirectWrites = opts.directWrites === "deny" || governanceActive || selectionReadOnly;
      const resolveProposalById = (proposalId: string): CopilotProposal | undefined => {
        const fromSink = sink.getById(proposalId);
        if (fromSink) return fromSink;
        const latest = this.store.getThread(graphId, threadId) ?? thread;
        for (let i = latest.messages.length - 1; i >= 0; i -= 1) {
          const prop = latest.messages[i]?.proposal;
          if (prop && prop.id === proposalId) return prop;
        }
        return undefined;
      };
      const slashPlan = prepareSlashAndGoalTurn({
        workspaceDir: this.workspaceDir, graphId, threadId, safeContent,
        governanceTurn: Boolean(governanceTurn), governanceActive, inspect: this.inspect, signal: abort.signal, now: this.now,
      });
      const effectiveTier: AssistantPermissionTier = slashPlan.forceReadonly ? "readonly" : permissionTier;
      const fullToolDeps: AssistantToolDeps = {
        graphId,
        workspaceDir: this.workspaceDir,
        store: this.graphStore,
        prefabs: this.prefabs,
        sink,
        inspect: this.inspect,
        clarification: clarificationSink,
        permissionTier: effectiveTier,
        includeBatchGraphTools: true,
        toolGroupMode: "full",
        resolveProposalById,
        ...(governanceActive ? { governanceBound: true } : {}),
        nextProposalId: () => `prop-${turnId}-${(this.proposalCounter++).toString(36)}`,
        now: this.now,
      };
      if (this.runner.resolveModelCapability) {
        let cachedVisionSupport: boolean | undefined;
        let visionResolved = false;
        setToolDepsVisionCapability(fullToolDeps, async () => {
          if (visionResolved) return cachedVisionSupport;
          visionResolved = true;
          try {
            const cap = await this.runner.resolveModelCapability!(effectiveModelOverride);
            cachedVisionSupport = cap.supportsImage === true;
          } catch {
            cachedVisionSupport = false;
          }
          return cachedVisionSupport;
        });
      }
      let assistantTools = [...buildAssistantTools(fullToolDeps), ...slashPlan.extraTools];
      if (isWorkspaceOnly) assistantTools = assistantTools.filter((tool) => !WORKSPACE_GRAPH_ONLY_TOOLS.has(tool.name));
      if (governanceTurn) {
        assistantTools = assistantTools.filter((tool) => GOVERNANCE_TURN_ASSISTANT_TOOL_ALLOWLIST.has(tool.name));
      } else if (governanceActive || selectionReadOnly || slashPlan.forceReadonly) {
        const allowReadonlyExplore = slashPlan.forceReadonly && !governanceActive && !selectionReadOnly;
        assistantTools = assistantTools.filter(
          (tool) => tool.name !== "submit_proposal" && tool.name !== "build_graph_patch" && tool.name !== "run_and_diagnose" &&
            tool.name !== "launch_agent_team" && (allowReadonlyExplore || tool.name !== "spawn_subagent") &&
            !ASSISTANT_WRITE_OR_EXEC_TOOLS.has(tool.name as AssistantToolName),
        );
      } else if (denyDirectWrites) {
        assistantTools = assistantTools.filter((tool) => tool.name !== "run_and_diagnose" && !ASSISTANT_WRITE_OR_EXEC_TOOLS.has(tool.name as AssistantToolName));
      }
      if (governanceTurn) {
        const binding = this.governance.get(threadId);
        if (!binding) throw new Error("治理回合没有有效的治理绑定");
        if (!canonicalDeepEqual(governanceTurn.claim.ctx.actor, binding.host.endpoint)) throw new Error("治理回合身份与绑定会话不符");
      }
      const governanceTools = governanceActive && governanceBinding
        ? buildAssistantGovernanceTools({
            host: governanceBinding.host, threadId, turnId,
            reserveRootStart: () => this.reserveGovernanceRootStart(threadId),
            ...(governanceTurn ? { claim: governanceTurn.claim } : {}),
            onRootStarted: (orderId) => { this.requestGovernanceTurn(threadId); if (pendingTransferOrders.length === 0) pendingTransferOrders.push(orderId); },
            now: this.now,
          })
        : [];

      const effectiveToolGroupMode: AssistantToolGroupMode = governanceTurn
        ? "full"
        : (opts.toolGroupMode ?? this.defaultToolGroupMode);
      const stickyGroups = this.threadActivatedGroups.get(threadId) ?? new Set<AssistantToolGroupId>();
      if (!this.threadActivatedGroups.has(threadId)) this.threadActivatedGroups.set(threadId, stickyGroups);
      const autoGroups =
        effectiveToolGroupMode === "progressive"
          ? detectAutoActivatedToolGroups({
              content: safeContent,
              hasAttachments: Boolean(opts.attachments && opts.attachments.length > 0),
              hasSelection: Boolean(validatedBundle),
              hasCapturedSecrets: capturedSecrets.length > 0,
              hasIdeContext: Boolean(opts.ideEditorContext?.filePath),
              isWorkspaceOnly,
              contextRefs: opts.contextRefs,
            })
          : [];
      for (const g of autoGroups) stickyGroups.add(g);
      for (const g of slashPlan.activateGroups) stickyGroups.add(g);

      let liveSessionRef: CopilotSession | undefined;
      const allEligibleAssistantTools = assistantTools;
      const { activeTools: activeAssistantTools, deferredTools } = partitionAssistantToolsByGroup(
        allEligibleAssistantTools,
        {
          mode: effectiveToolGroupMode,
          activeGroups: [...stickyGroups],
          onActivateGroups: (groups) =>
            activateAssistantToolGroups({
              groups,
              allEligibleAssistantTools,
              stickyGroups,
              liveSessionRef,
            }),
        },
      );
      const tools = [...activeAssistantTools, ...governanceTools];
      const allPromptToolNames = [
        ...new Set([
          ...allEligibleAssistantTools.map((t) => t.name),
          ...activeAssistantTools.map((t) => t.name),
          ...governanceTools.map((t) => t.name),
        ]),
      ];
      const workspaceSnapshot = this.inspect?.workspaceSnapshot?.();
      let intakeActiveRoots: AssistantGovernanceActiveRoot[] | undefined;
      if (governanceActive && !governanceTurn && governanceBinding?.host.listActiveRoots) {
        try { intakeActiveRoots = await governanceBinding.host.listActiveRoots(); } catch { intakeActiveRoots = undefined; }
      }
      const governancePrompt = [opts.governance?.trim(), governanceActive ? renderGovernanceBindingPrompt(governanceTurn ? "dispatch" : "intake", intakeActiveRoots) : ""]
        .filter((part): part is string => typeof part === "string" && part.length > 0).join("\n\n");
      const cropOnlyUris = new Set((validatedBundle?.items ?? []).filter((it) => it.assetIsolation === "cropOnly" && it.origin.kind === "asset").map((it) => (it.origin as { kind: "asset"; uri: string }).uri.trim().replace(/\\/g, "/")));
      const filteredAttachments = cropOnlyUris.size > 0 && opts.attachments ? opts.attachments.filter((a) => !cropOnlyUris.has(a.uri.trim().replace(/\\/g, "/"))) : opts.attachments;
      const memoryDigest = governanceTurn
        ? undefined
        : this.assistantMemory?.buildPromptDigest({ projectId: this.workspaceDir, graphId });
      const secretVaultSummary = governanceTurn ? undefined : this.secretVault?.buildPromptSummary();
      const graphDigest = governanceTurn
        ? undefined
        : buildAssistantGraphDigest(graphId, this.graphStore, this.prefabs).summaryText;

      // AI-3：KV 缓存友好滚动压缩（尊重线程级上下文管理配置 keepRecentMessages / autoCompactThreshold）
      const priorMessages = thread.messages;
      const keepRecent = thread.meta.contextSettings?.keepRecentMessages ?? this.keepRecentHistoryMessages;
      const compactThreshold =
        thread.meta.contextSettings?.autoCompactThreshold ?? this.maxRecentHistoryMessages;
      let rollingSummary = thread.meta.rollingSummary;
      const uncompactedCount = priorMessages.length - (rollingSummary?.compactedCount ?? 0);
      if (!governanceTurn && uncompactedCount > compactThreshold) {
        rollingSummary = buildDeterministicRollingSummary(
          priorMessages,
          rollingSummary,
          this.now,
          keepRecent,
        );
        await this.withLockedStore(threadId, () => {
          this.store.updateRollingSummary(graphId, threadId, rollingSummary!);
        });
      }
      const historyMessages = governanceTurn
        ? []
        : buildStructuredHistoryMessages({
            messages: priorMessages,
            rollingSummary,
            keepRecentMessages: keepRecent,
          });
      const pinnedContext = thread.meta.pinnedContext ?? [];
      const pinnedContextDigest =
        !governanceTurn && pinnedContext.length > 0
          ? pinnedContext
              .map((item) => `- [${item.kind}] ${item.label}${item.value ? `: ${item.value}` : ""}`)
              .join("\n")
          : "";

      // 前台 Agent 切换：外置 CLI 借用引擎（ext:claude / ext:pi / ext:codex）接管本轮前台回复
      const mainPromptState = !governanceTurn ? this.inspect?.subagents?.getMainAssistantPrompt() : undefined;
      const threadCustomPrompt = !governanceTurn ? (thread.meta.customSystemPrompt?.trim() ?? "") : "";
      const activeForegroundId = !governanceTurn ? (thread.meta.foregroundAgentId?.trim() || "builtin:assistant") : "builtin:assistant";
      if (!governanceTurn && this.inspect?.subagents) {
        const extResult = await runForegroundExternalCliTurn({
          graphId, threadId, turnId, foregroundAgentId: activeForegroundId, effectiveContent: slashPlan.effectiveContent,
          ...(mainPromptState?.customized ? { mainPromptText: mainPromptState.prompt } : {}),
          ...(threadCustomPrompt ? { threadCustomPrompt } : {}),
          rollingSummaryText: rollingSummary?.text, pinnedContextDigest, graphDigest,
          ideEditorContext: opts.ideEditorContext, recentHistory: historyMessages.slice(-4),
          existingExternalCliSessions: thread.meta.externalCliSessions, governanceActive, permissionTier,
          signal: abort.signal, subagents: this.inspect.subagents, now: this.now,
          withLockedStore: (tid, fn) => this.withLockedStore(tid, fn),
          store: this.store, emit: (tid, ev) => this.emit(tid, ev, opts.onEvent),
        });
        if (extResult) return extResult;
      }

      const foregroundPersonaOverlay = !governanceTurn
        ? await resolveReadonlyForegroundPersonaOverlay(activeForegroundId, this.inspect?.subagents)
        : "";
      const selectionHistoryTags = governanceTurn
        ? []
        : priorMessages
            .slice(-10)
            .filter((m) => m.selection !== undefined)
            .map((m) => summarizeSelectionForHistory(m.selection!));
      const effectiveThinkingLevel =
        normalizeCopilotThinkingLevel(opts.thinkingLevel) ??
        normalizeCopilotThinkingLevel(thread.meta.thinkingLevel) ??
        this.defaultThinkingLevel;

      const baseSystemPrompt = renderAssistantSystemPrompt({
        graphId,
        history: governanceTurn ? priorMessages : [],
        permissionTier,
        attachments: filteredAttachments,
        toolNames: allPromptToolNames,
        governanceBound: governanceActive,
        governanceTurn: Boolean(governanceTurn),
        readOnlySelectionDiscussion: selectionReadOnly,
        staticWorkspaceOnly: !governanceTurn,
        ...(selectionHistoryTags.length > 0 ? { selectionHistoryTags } : {}),
        ...(governancePrompt ? { governance: governancePrompt } : {}),
        ...(memoryDigest ? { memoryDigest } : {}),
        ...(secretVaultSummary ? { secretVaultSummary } : {}),
        ...(workspaceSnapshot ? { workspaceSnapshot } : {}),
      });
      const systemPrompt = [
        baseSystemPrompt,
        composeCustomPromptLayers({ mainPrompt: mainPromptState, threadCustomPrompt }),
        foregroundPersonaOverlay,
        pinnedContextDigest ? `\n\n[用户在上下文管理台钉选的常驻上下文]\n${pinnedContextDigest}` : "",
      ]
        .filter(Boolean)
        .join("");

      // F-01：模型调用前共享额度门控检查（被冻结范围不再创建会话/发送推理请求）。
      const availCtx = this.availability ? resolveAvailabilityContext(this.resolveQuotaContext, effectiveModelOverride) : undefined;
      let acquiredProbeScopeId: string | undefined;
      let probeResolved = false;
      if (this.availability && availCtx) {
        const gate = this.availability.checkQuotaGate(availCtx);
        if (!gate.allowed) {
          if (gate.probeNeeded && this.availability.acquireRecoveryProbe(gate.state.scopeId)) {
            acquiredProbeScopeId = gate.state.scopeId;
          } else {
            const blockedMsg = formatQuotaBlockedMessage(gate.state);
            if (this.aborts.get(threadId) === abort) this.aborts.delete(threadId);
            this.emit(threadId, { type: "assistant_turn_error", threadId, turnId, message: blockedMsg, domainCode: "SHARED_QUOTA_EXHAUSTED" }, opts.onEvent);
            const err = new Error(blockedMsg) as Error & { code: string; state: typeof gate.state };
            err.code = "SHARED_QUOTA_EXHAUSTED";
            err.state = gate.state;
            throw err;
          }
        }
      }

      let preIssueCallId: string | undefined;
      if (this.modelCalls !== undefined && this.sessionAllowanceMicros !== undefined && governanceTurn === undefined) {
        const inputTokens = Math.max(1, Buffer.byteLength(`${systemPrompt}\n${effectiveContent}`, "utf8") + 16_384);
        const callId = `assistant-preissue/${threadId}/${turnId}`;
        const reserved = this.modelCalls.reserve({
          callId, accountId: `session/${threadId}`, kind: "assistant-preissue", governanceAvailableMicros: this.sessionAllowanceMicros,
          inputTokens, maxOutputTokens: this.sessionMaxOutputTokens, rates: this.sessionRates ?? { input: 0, output: 0 }, now: this.now(),
        });
        if (!reserved.ok) {
          if (acquiredProbeScopeId) this.availability?.releaseRecoveryProbe?.(acquiredProbeScopeId);
          if (this.aborts.get(threadId) === abort) this.aborts.delete(threadId);
          throw new Error(`会话模型额度不足，已停止本次调用：${reserved.reason}`);
        }
        preIssueCallId = callId;
      }

      let session: CopilotSession;
      try {
        session = await this.runner.createSession({
          tools,
          ...(deferredTools.length > 0 ? { deferredTools } : {}),
          systemPrompt,
          ...(historyMessages.length > 0 ? { historyMessages } : {}),
          ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
          ...(effectiveModelOverride ? { modelOverride: effectiveModelOverride } : {}),
        });
        liveSessionRef = session;
      } catch (err) {
        if (acquiredProbeScopeId) this.availability?.releaseRecoveryProbe?.(acquiredProbeScopeId);
        if (this.aborts.get(threadId) === abort) this.aborts.delete(threadId);
        if (preIssueCallId !== undefined) this.modelCalls?.release(preIssueCallId, "会话创建失败，未发起模型调用");
        throw err;
      }
      if (abort.signal.aborted) {
        if (this.aborts.get(threadId) === abort) this.aborts.delete(threadId);
        await Promise.resolve(session.dispose?.()).catch(() => undefined);
        if (preIssueCallId !== undefined) this.modelCalls?.release(preIssueCallId, "会话创建后被取消，未发起模型调用");
        return { turnId, threadId };
      }
      try {
        if (governanceTools.length > 0) assertAssistantGovernanceAllowlist(session.getActiveToolNames(), governanceTools.map((tool) => tool.name));
        else assertAssistantToolAllowlist(session.getActiveToolNames(), { allowGovernanceTools: false });
        if (denyDirectWrites) {
          const activeNames = session.getActiveToolNames();
          const leaked = activeNames.filter(
            (name) =>
              name === "run_and_diagnose" ||
              ASSISTANT_WRITE_OR_EXEC_TOOLS.has(name as AssistantToolName),
          );
          if (governanceActive || selectionReadOnly) {
            if (activeNames.includes("submit_proposal")) leaked.push("submit_proposal");
            if (activeNames.includes("build_graph_patch")) leaked.push("build_graph_patch");
          }
          if (leaked.length > 0) {
            throw new CopilotSecurityError(selectionReadOnly ? `只读标注讨论回合禁止写图/提案/执行工具：${leaked.join(", ")}` : `治理绑定会话禁止直接写图/执行工具：${leaked.join(", ")}；结构变更必须走治理端口`);
          }
        }
      } catch (err) {
        if (this.aborts.get(threadId) === abort) this.aborts.delete(threadId);
        await Promise.resolve(session.dispose?.()).catch(() => undefined);
        throw err;
      }
      if (this.aborts.get(threadId) === abort) this.sessions.set(threadId, session);

      const toolCalls: AssistantMessage["toolCalls"] = [];
      let thinking = "";
      let text = "";
      const parts: AssistantPart[] = [];
      let proposal: CopilotProposal | undefined;
      let turnApplied: AppliedOutcome | undefined;
      let assistantText = "";
      let lastAssistantError: string | undefined;
      const turnUsage = { seen: false, input: 0, output: 0, cacheRead: 0, estimatedUsd: 0, ...(effectiveModelOverride?.model ? { model: effectiveModelOverride.model } : {}) };
      let usageMessageId: string | undefined;
      const usageSnapshot = (): AssistantTurnUsage | undefined =>
        turnUsage.seen ? { inputTokens: turnUsage.input, outputTokens: turnUsage.output, cacheReadTokens: turnUsage.cacheRead, estimatedUsd: turnUsage.estimatedUsd, ...(turnUsage.model ? { model: turnUsage.model } : {}) } : undefined;

      const appendDelta = (type: "thinking" | "text", delta: string): void => {
        if (type === "text") text += delta; else thinking += delta;
        const last = parts[parts.length - 1];
        if (last && last.type === type) last.text += delta; else parts.push({ type, text: delta });
      };
      const onToolStart = (callId: string, name: string, args?: unknown): void => {
        const startedAt = this.now();
        toolCalls.push({ id: callId, tool: name, ...(args !== undefined ? { args } : {}), summary: "运行中…", startedAt });
        parts.push({ type: "tool", callId, tool: name, summary: "运行中…", startedAt });
      };
      const onToolEnd = (callId: string, name: string, result: unknown, isError: boolean): void => {
        const effectiveIsError = isError || unwrapToolResult(result).text.startsWith("ERROR:");
        const detail = safeStringify(result);
        const summary = summarizeToolResult(name, result, effectiveIsError);
        const endedAt = this.now();
        for (let i = parts.length - 1; i >= 0; i--) {
          const p = parts[i]!;
          if (p.type === "tool" && p.callId === callId) {
            p.summary = summary;
            if (detail.length > 0) p.detail = detail.length > 4000 ? `${detail.slice(0, 4000)}…` : detail;
            p.isError = effectiveIsError;
            p.endedAt = endedAt;
            break;
          }
        }
        const call = toolCalls.find((c) => c.id === callId);
        if (call) { call.summary = summary; call.isError = effectiveIsError; call.endedAt = endedAt; }
        if (!effectiveIsError) {
          const serverArtifact = extractServerUiArtifactFromToolResult(result);
          if (serverArtifact) parts.push({ type: "ui", artifact: serverArtifact });
        }
        const applied = readAppliedOutcome(name, result, effectiveIsError);
        if (applied !== undefined) {
          let proposalId = applied.proposalId;
          if (!proposalId && call && isRecord(call.args) && isRecord(call.args.proposal) && typeof call.args.proposal.id === "string" && call.args.proposal.id.length > 0) {
            proposalId = call.args.proposal.id;
          }
          turnApplied = { ...applied, ...(proposalId !== undefined ? { proposalId } : {}) };
        }
      };

      const unsubscribe = session.subscribe
        ? session.subscribe((raw: unknown) => {
            const usage = usageFromSessionEvent(raw);
            if (usage !== undefined && (usage.messageId === undefined || usage.messageId !== usageMessageId)) {
              usageMessageId = usage.messageId ?? usageMessageId;
              turnUsage.seen = true;
              turnUsage.input += usage.input;
              turnUsage.output += usage.output;
              turnUsage.cacheRead += usage.cacheRead;
              turnUsage.estimatedUsd += usage.estimatedUsd;
              if (usage.model) turnUsage.model = usage.model;
            }
            const errInfo = extractAssistantMessageError(raw);
            if (errInfo.isAssistantMessageEnd) lastAssistantError = errInfo.error;
            const mapped = mapAssistantSessionEvent(threadId, turnId, raw, toolCalls, (d) => appendDelta("thinking", d), (d) => appendDelta("text", d), onToolStart, onToolEnd);
            if (mapped) this.emit(threadId, mapped, opts.onEvent);
          })
        : undefined;

      try {
        if (governanceTurn?.claim.meter !== undefined) (governanceTurn.claim.meter as { modelStarted?: boolean }).modelStarted = true;
        const attachmentImages: Array<{ type: "image"; data: string; mimeType: string }> = [];
        if (filteredAttachments && filteredAttachments.length > 0 && this.inspect?.loadImageAttachment) {
          let allowVision = true;
          if (this.runner.resolveModelCapability) {
            try {
              const cap = await this.runner.resolveModelCapability(effectiveModelOverride);
              if (cap.supportsImage === false) allowVision = false;
            } catch (capErr) {
              console.debug("[assistant-service] resolveModelCapability failed, keeping default vision probe:", capErr);
            }
          }
          if (allowVision) {
            for (const att of filteredAttachments.slice(0, 4)) {
              const loaded = this.inspect.loadImageAttachment({
                graphId,
                uri: att.uri,
                ...(att.mimeType ? { mimeType: att.mimeType } : {}),
              });
              if (loaded && loaded.data) {
                attachmentImages.push({ type: "image", data: loaded.data, mimeType: loaded.mimeType });
              }
            }
          }
        }
        const mergedImages = [...(builtSelection?.images ?? []), ...attachmentImages];
        const baseTurnContent = builtSelection ? builtSelection.text : slashPlan.effectiveContent;
        const turnPrompt = governanceTurn
          ? baseTurnContent
          : renderAssistantTurnEnvelope({
              ...(graphDigest ? { graphDigest } : {}),
              ...(opts.contextRefs && opts.contextRefs.length > 0 ? { contextRefs: opts.contextRefs } : {}),
              ...(opts.ideEditorContext ? { ideEditorContext: opts.ideEditorContext } : {}),
              ...(slashPlan.activeGoalContext ? { activeGoalContext: slashPlan.activeGoalContext } : {}),
              ...(workspaceSnapshot?.graphs ? { workspaceGraphs: workspaceSnapshot.graphs } : {}),
              ...(workspaceSnapshot?.environmentExcerpt
                ? { environmentExcerpt: workspaceSnapshot.environmentExcerpt }
                : {}),
              userContent: baseTurnContent,
            });
        await session.run(turnPrompt, mergedImages.length > 0 ? { images: mergedImages } : undefined);
        await finalizeGoalLoopIfActive({
          plan: slashPlan, graphId, threadId, session, signal: abort.signal, now: this.now,
          hasClarification: () => Boolean(clarification),
          onRoundBanner: (banner) => { appendDelta("text", banner); this.emit(threadId, { type: "assistant_text_delta", threadId, turnId, delta: banner }, opts.onEvent); },
        });
        if (sink.latest() && !abort.signal.aborted) {
          for (let round = 1; round <= this.maxRounds; round++) {
            const current = sink.latest()!;
            const result = validateProposalAgainstStore({ graphId, proposal: current, graphStore: this.graphStore, prefabs: this.prefabs, now: this.now });
            if (result.ok) { proposal = { ...current, diagnostics: result.diagnostics }; break; }
            if (round < this.maxRounds && !abort.signal.aborted) {
              lastAssistantError = undefined;
              await session.run(`第 ${round} 轮内核复验未通过，请修正 ops 后重新 submit_proposal：\n${formatDiagnostics(result.diagnostics)}`);
            } else {
              proposal = { ...current, diagnostics: result.diagnostics };
            }
          }
        }
        assistantText = session.getLastAssistantText() ?? "";
      } catch (err) {
        if (governanceTurn && abort.signal.aborted) return { turnId, threadId, ...(usageSnapshot() ? { usage: usageSnapshot() } : {}), skipped: true };
        let observedQuota: ReturnType<AssistantAvailabilityPort["observeError"]> | undefined;
        if (this.availability && availCtx && !abort.signal.aborted) {
          observedQuota = this.availability.observeError(availCtx, err);
          probeResolved = true;
        }
        const domainCode = observedQuota?.category === "shared_quota_exhausted" ? "SHARED_QUOTA_EXHAUSTED" : err instanceof ModelNotConfiguredError ? "MODEL_NOT_CONFIGURED" : undefined;
        const errorMessage = redactAssistantError(err instanceof Error ? err.message : String(err));
        let lastText = "";
        try { lastText = session.getLastAssistantText() ?? ""; } catch (readErr) { console.debug("[assistant-service] getLastAssistantText failed:", readErr); }
        const partial: AssistantMessage = { id: `m-${turnId}-a`, role: "assistant", content: lastText || text, createdAt: this.now(), ...(toolCalls.length > 0 ? { toolCalls } : {}), ...(thinking ? { thinking } : {}), ...(parts.length > 0 ? { parts } : {}), error: errorMessage };
        await this.withLockedStore(threadId, () => this.store.appendMessage(graphId, threadId, partial));
        this.emit(threadId, { type: "assistant_turn_done", threadId, turnId, message: partial }, opts.onEvent);
        this.emit(threadId, { type: "assistant_turn_error", threadId, turnId, message: errorMessage, ...(domainCode !== undefined ? { domainCode } : {}) }, opts.onEvent);
        return { turnId, threadId, message: partial, ...(usageSnapshot() ? { usage: usageSnapshot() } : {}) };
      } finally {
        if (preIssueCallId !== undefined && this.modelCalls !== undefined) {
          const usage = usageSnapshot();
          if (usage !== undefined) {
            const actual = actualMicrosForUsage(usage, this.sessionRates);
            if (actual !== undefined) { this.modelCalls.settle(preIssueCallId, actual, usage); turnSpentMicros = actual; }
            else this.modelCalls.markUnknown(preIssueCallId, "模型未上报费用且缺少可核定费率");
          } else if (abort.signal.aborted) this.modelCalls.markUnknown(preIssueCallId, "会话回合被取消，模型用量未知");
          else this.modelCalls.markUnknown(preIssueCallId, "模型未上报用量，保留预留待核对");
        }
        for (const orderId of pendingTransferOrders) this.transferSessionBudget(threadId, orderId, turnSpentMicros);
        unsubscribe?.();
        slashPlan.cleanup?.();
        if (acquiredProbeScopeId && !probeResolved) this.availability?.releaseRecoveryProbe?.(acquiredProbeScopeId);
        if (this.aborts.get(threadId) === abort) this.aborts.delete(threadId);
        if (this.sessions.get(threadId) === session) this.sessions.delete(threadId);
        await Promise.resolve(session.dispose()).catch(() => undefined);
      }

      if (lastAssistantError !== undefined && !abort.signal.aborted) {
        let observedQuota: ReturnType<AssistantAvailabilityPort["observeError"]> | undefined;
        if (this.availability && availCtx) { observedQuota = this.availability.observeError(availCtx, lastAssistantError); probeResolved = true; }
        const domainCode = observedQuota?.category === "shared_quota_exhausted" ? "SHARED_QUOTA_EXHAUSTED" : undefined;
        this.emit(threadId, { type: "assistant_turn_error", threadId, turnId, message: lastAssistantError, ...(domainCode !== undefined ? { domainCode } : {}) }, opts.onEvent);
        const turnErr = new Error(lastAssistantError) as Error & { code?: string };
        if (domainCode !== undefined) turnErr.code = domainCode;
        throw turnErr;
      }
      if (this.availability && availCtx && !abort.signal.aborted) { this.availability.recordSuccess(availCtx); probeResolved = true; }

      const appliedToCurrentProposal = proposal !== undefined && turnApplied !== undefined && (turnApplied.proposalId === undefined || turnApplied.proposalId === proposal.id);
      const appliedAt = this.now();
      const materializedParts = materializeOpenUiParts(parts, appliedAt);
      const message: AssistantMessage = {
        id: `m-${turnId}-a`, role: "assistant", content: assistantText, createdAt: appliedAt,
        ...(toolCalls.length > 0 ? { toolCalls } : {}), ...(proposal ? { proposal } : {}),
        ...(appliedToCurrentProposal && turnApplied !== undefined ? { proposalApplied: { version: turnApplied.version, ...(turnApplied.minor ? { minor: true } : { fromVersion: Math.max(1, turnApplied.version - 1) }), at: appliedAt } } : {}),
        ...(clarification ? { clarification } : {}), ...(thinking ? { thinking } : {}), ...(materializedParts.length > 0 ? { parts: materializedParts } : {}),
      };
      await this.withLockedStore(threadId, () => {
        this.store.appendMessage(graphId, threadId, message);
        if (turnApplied !== undefined && !appliedToCurrentProposal) {
          backfillCrossTurnProposalApplied({ store: this.store, graphId, threadId, turnApplied, appliedAt });
        }
      });

      if (clarification) {
        this.emit(threadId, { type: "assistant_clarification", threadId, turnId, question: clarification.question, options: clarification.options, ...(clarification.allowFreeText !== undefined ? { allowFreeText: clarification.allowFreeText } : {}) }, opts.onEvent);
      }
      if (proposal) this.emit(threadId, { type: "assistant_proposal_ready", threadId, turnId, proposal }, opts.onEvent);
      this.emit(threadId, { type: "assistant_turn_done", threadId, turnId, message }, opts.onEvent);
      return { turnId, threadId, message, ...(usageSnapshot() ? { usage: usageSnapshot() } : {}) };
    } finally {
      if (requestKey && this.inFlightRequests.get(requestKey)?.turnId === turnId) this.inFlightRequests.delete(requestKey);
      if (governanceTimer !== undefined) clearTimeout(governanceTimer);
      releaseTurn();
      if (this.turnTails.get(threadId) === myTurn) this.turnTails.delete(threadId);
      if (!governanceTurn) this.turnKinds.delete(threadId);
      else if (this.turnKinds.get(threadId) === "governance") this.turnKinds.delete(threadId);
      if (!governanceTurn) {
        const binding = this.governance.get(threadId);
        if (binding !== undefined) {
          if (this.governanceConfig?.autoSchedule !== false) queueMicrotask(() => this.requestGovernanceTurn(threadId));
          try { this.governanceConfig?.onThreadIdle?.({ threadId, domain: binding.domain }); } catch (idleErr) { console.debug("[assistant-service] onThreadIdle failed:", idleErr); }
        }
      }
    }
  }

  async abortTurn(threadId: string): Promise<{ aborted: boolean }> {
    const abort = this.aborts.get(threadId);
    if (!abort) return { aborted: false };
    abort.abort();
    const session = this.sessions.get(threadId);
    if (session?.abort) await session.abort().catch(() => undefined);
    return { aborted: true };
  }

  getContextOverview(graphId: string, threadId: string): AssistantContextOverview {
    return buildContextOverview({ store: this.store, graphId, threadId, defaultKeepRecent: this.keepRecentHistoryMessages, defaultAutoCompact: this.maxRecentHistoryMessages, subagents: this.inspect?.subagents });
  }

  async compactContext(graphId: string, threadId: string, opts: { customSummary?: string; reset?: boolean; keepRecentMessages?: number } = {}): Promise<AssistantContextOverview> {
    await this.withLockedStore(threadId, () => applyCompactContext({ store: this.store, graphId, threadId, now: this.now, defaultKeepRecent: this.keepRecentHistoryMessages, opts }));
    return this.getContextOverview(graphId, threadId);
  }

  async updateContextConfig(
    graphId: string,
    threadId: string,
    patch: { foregroundAgentId?: string | null; customSystemPrompt?: string | null; pinnedContext?: AssistantPinnedContextItem[]; contextSettings?: AssistantContextSettings; clearExternalCliSession?: string },
  ): Promise<AssistantContextOverview> {
    await this.withLockedStore(threadId, () => {
      this.store.updateContextMeta(graphId, threadId, {
        ...(patch.foregroundAgentId !== undefined ? { foregroundAgentId: patch.foregroundAgentId } : {}),
        ...(patch.customSystemPrompt !== undefined ? { customSystemPrompt: patch.customSystemPrompt } : {}),
        ...(patch.pinnedContext !== undefined ? { pinnedContext: patch.pinnedContext } : {}),
        ...(patch.contextSettings !== undefined ? { contextSettings: patch.contextSettings } : {}),
        ...(patch.clearExternalCliSession ? { externalCliSession: { runtimeId: patch.clearExternalCliSession, sessionId: null } } : {}),
      });
    });
    return this.getContextOverview(graphId, threadId);
  }

  async draftField(graphId: string, nodeUid: string, field: "persona" | "acceptance" | "script", instruction?: string): Promise<{ draft: string; rationale?: string }> {
    return runDraftField({ graphStore: this.graphStore, prefabs: this.prefabs, runner: this.runner, graphId, nodeUid, field, instruction });
  }

  private withLockedStore<T>(threadId: string, fn: () => Promise<T> | T): Promise<T> {
    this.pendingLocks.set(threadId, (this.pendingLocks.get(threadId) ?? 0) + 1);
    return this.store.withThreadLock(threadId, fn).finally(() => {
      const next = (this.pendingLocks.get(threadId) ?? 1) - 1;
      if (next <= 0) this.pendingLocks.delete(threadId);
      else this.pendingLocks.set(threadId, next);
    });
  }
  private emit(threadId: string, ev: AssistantStreamEvent, onEvent?: (ev: AssistantStreamEvent) => void): void {
    this.publish?.(threadId, ev);
    onEvent?.(ev);
  }
}
