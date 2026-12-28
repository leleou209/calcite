/**
 * Governance Runtime Ephemeral Worker Executor.
 *
 * Executes runtime-only ephemeral worker steps through the Pi / node-agent
 * `ExecutorFactoryV2` pipeline WITHOUT creating or mutating persistent nodes
 * in `GraphTopologyDef`:
 * - Compiles a transient `CompiledNodePlan` from `spec.prefabId`, `spec.label`,
 *   optional `model`/`provider`, and read-only mounted Mission Knowledge Rack
 * - Supports stacked isolated Git worktrees via `worktreePool` (both writable
 *   steps and read-only verification steps referencing active upstream runs)
 * - Updates live `EphemeralWorkerPool` status (`working` / `currentTool` /
 *   `worktreePath` / `done`) and emits transient graph SSE events
 * - Hooks into `CommanderSessionPool` abort controllers so pause/stop/takeover
 *   immediately cancels in-flight ephemeral workers
 */
import {
  canonicalJson,
  sha256Hex,
  type CompiledNodePlan,
  type ExecutorCreateContextV2,
  type Governance as G,
  type NodeConfig,
  type NodeHooksV2,
  type NodeInstanceDef,
} from "@calcite/contract";
import { computeConfigHash } from "@calcite/graph";
import { runWithPathSandboxWriteAllowlist } from "@calcite/node-agent";
import type { EphemeralWorkerStatus } from "../ephemeral-pool.ts";
import { createEphemeralTraceCollector } from "../mechanical-assurance.ts";
import type { GovernanceEventBridge } from "./event-bridge.ts";
import {
  isRateLimitOrQuotaErrorText,
  normalizeFallbackSpec,
  type GovernanceModelController,
} from "./model-fallback.ts";
import type { CommanderSessionPool } from "./session-pool.ts";
import type {
  EphemeralStepExecutionRequest,
  EphemeralStepExecutionResult,
  EphemeralWorktreeDiffLike,
  EphemeralWorktreeLeaseLike,
  GovernanceRuntimeDeps,
} from "./types.ts";

export interface EphemeralWorkerExecutorOptions {
  deps: GovernanceRuntimeDeps;
  now: () => number;
  eventBridge: GovernanceEventBridge;
  modelController: GovernanceModelController;
  sessionPool: CommanderSessionPool;
}

function extractCabinetId(req: EphemeralStepExecutionRequest): string | undefined {
  const explicit = req.missionCabinet?.cabinetId?.trim();
  if (explicit) return explicit;
  const ref = req.missionCabinet?.cabinetRef?.trim();
  if (ref && ref.startsWith("cabinetId://")) {
    const stripped = ref.slice("cabinetId://".length).trim();
    if (stripped) return stripped;
  }
  return undefined;
}

function buildEphemeralPrompt(req: EphemeralStepExecutionRequest): string {
  const parts: string[] = [];
  const goal = req.goal.trim();
  if (goal) parts.push(goal);
  const guidance = req.guidance?.trim();
  if (guidance && !goal.includes(guidance)) {
    parts.push(`补充指导：\n${guidance}`);
  }
  if (req.missionCabinet?.folderPath) {
    const refLabel = req.missionCabinet.cabinetRef ?? req.missionCabinet.folderPath;
    parts.push(
      `【任务知识架（只读挂载）】${refLabel}（目录：${req.missionCabinet.folderPath}）。` +
      "执行前请遵守其中的 constraints.md 与 contracts.md，切勿尝试修改任务知识架。",
    );
  }
  if (req.spec.ownedPaths && req.spec.ownedPaths.length > 0) {
    parts.push(
      `【文件写边界（ownedPaths）】本次任务仅修改以下归属路径，严禁触碰兄弟任务文件：${req.spec.ownedPaths.join(", ")}`,
    );
  }
  return parts.join("\n\n");
}

function ephemeralActorOf(req: EphemeralStepExecutionRequest): G.Endpoint {
  if (req.actor) return req.actor;
  return {
    ...req.domain,
    kind: "commander",
    chamberPath: [],
    nodeUid: req.workerId,
    incarnation: `ephemeral:${req.spec.prefabId}`,
  };
}

export class EphemeralWorkerExecutor {
  private readonly deps: GovernanceRuntimeDeps;
  private readonly now: () => number;
  private readonly eventBridge: GovernanceEventBridge;
  private readonly modelController: GovernanceModelController;
  private readonly sessionPool: CommanderSessionPool;

  constructor(opts: EphemeralWorkerExecutorOptions) {
    this.deps = opts.deps;
    this.now = opts.now;
    this.eventBridge = opts.eventBridge;
    this.modelController = opts.modelController;
    this.sessionPool = opts.sessionPool;
  }

  /** Compile a transient `CompiledNodePlan` without mutating any persistent `GraphTopologyDef`. */
  compileEphemeralNode(req: EphemeralStepExecutionRequest): {
    node: CompiledNodePlan;
    effectiveProvider?: string;
    effectiveModel?: string;
  } {
    const prefabId = req.spec.prefabId.trim();
    const label = req.spec.label.trim();
    if (!prefabId) throw new Error("临时工人缺少 prefabId");
    if (!label) throw new Error("临时工人缺少 label");

    if (req.allowedPrefabIds !== undefined && !req.allowedPrefabIds.has(prefabId)) {
      throw new Error(`临时工人预制件「${prefabId}」未获准用于当前任务`);
    }

    const prefabs = this.deps.prefabs();
    const def = prefabs.get(prefabId);
    if (!def) {
      throw new Error(`临时工人预制件不存在：${prefabId}`);
    }
    if (
      def.assetKind === "pack" ||
      def.assetKind === "chamber" ||
      def.defaults.subgraph?.mode === "chamber" ||
      def.defaults.authority?.role === "assistant" ||
      def.defaults.sharedNode !== undefined ||
      def.defaults.assistantProxy !== undefined
    ) {
      throw new Error(`预制件「${prefabId}」不可用于临时执行工人`);
    }

    const cabinetId = extractCabinetId(req);
    const existingMounts = Array.isArray(def.defaults.cabinetMounts) ? def.defaults.cabinetMounts : [];
    const mergedCabinetMounts = cabinetId
      ? [...new Set([...existingMounts, cabinetId])]
      : undefined;

    const overrides: NodeInstanceDef["overrides"] = {
      label,
      ...(req.spec.provider?.trim() ? { provider: req.spec.provider.trim() } : {}),
      ...(req.spec.model?.trim() ? { model: req.spec.model.trim() } : {}),
      ...(req.spec.thinkingLevel !== undefined ? { thinkingLevel: req.spec.thinkingLevel } : {}),
      ...(req.spec.maxTokens !== undefined ? { maxTokens: req.spec.maxTokens } : {}),
      ...(req.spec.persona?.trim() ? { persona: req.spec.persona.trim() } : {}),
      ...(mergedCabinetMounts ? { cabinetMounts: mergedCabinetMounts } : {}),
      // 强制只读 worker 身份：保证 canWriteGovernanceCabinet() === false（任务知识架只读挂载）。
      authority: { role: "worker" },
    };

    const primitive = def.primitive;
    const syntheticInstance: NodeInstanceDef = {
      uid: req.workerId,
      primitive,
      prefabId,
      lifecycle: "active",
      execMode: "active",
      overrides,
    };

    const resolvedConfig = prefabs.resolveInstance(syntheticInstance);
    const modelInfo = this.modelController.resolveEphemeralWorkerModel(
      req.spec.provider || req.spec.model
        ? {
            ...(req.spec.provider ? { provider: req.spec.provider } : {}),
            ...(req.spec.model ? { model: req.spec.model } : {}),
          }
        : undefined,
      resolvedConfig,
    );

    const vaultAccess =
      req.missionCabinet && req.missionCabinet.writable !== true && resolvedConfig.knowledgeAccess?.vault !== "off"
        ? { ...(resolvedConfig.knowledgeAccess ?? {}), vault: "readonly" as const }
        : resolvedConfig.knowledgeAccess;

    const resolvedExternalAgent = resolvedConfig.externalAgent?.enabled
      ? {
          ...resolvedConfig.externalAgent,
          ...(req.spec.model?.trim() ? { model: req.spec.model.trim() } : {}),
        }
      : resolvedConfig.externalAgent;

    const config: NodeConfig = {
      ...resolvedConfig,
      authority: { role: "worker" },
      ...(resolvedExternalAgent ? { externalAgent: resolvedExternalAgent } : {}),
      ...(mergedCabinetMounts ? { cabinetMounts: mergedCabinetMounts } : {}),
      ...(vaultAccess ? { knowledgeAccess: vaultAccess } : {}),
      ...(req.writable === false && !resolvedExternalAgent?.enabled && resolvedConfig.toolMode === "readwrite"
        ? { toolMode: "readonly" }
        : {}),
      ...(modelInfo.effectiveProvider && !resolvedConfig.provider
        ? { provider: modelInfo.effectiveProvider }
        : {}),
      ...(modelInfo.effectiveModel && !resolvedConfig.model
        ? { model: modelInfo.effectiveModel }
        : {}),
    };

    const node: CompiledNodePlan = {
      uid: req.workerId,
      primitive,
      prefabId,
      execMode: "active",
      config,
      configHash: computeConfigHash(config, primitive),
      incoming: [],
      outgoing: [],
      barrierIncoming: [],
      rejectIncoming: [],
      rejectOutgoing: [],
      errorOutgoing: [],
      conditionalOutgoing: {},
    };

    return {
      node,
      effectiveProvider: modelInfo.effectiveProvider ?? config.provider,
      effectiveModel: modelInfo.effectiveModel ?? config.model,
    };
  }

  private emitWorkerStatus(
    req: EphemeralStepExecutionRequest,
    status: EphemeralWorkerStatus,
    patch?: { currentTool?: string | null; worktreePath?: string | null },
  ): void {
    try {
      if (req.ephemeralPool?.get(req.workerId)) {
        req.ephemeralPool.updateStatus(req.workerId, {
          status,
          stepId: req.stepId,
          ...(patch?.currentTool !== undefined ? { currentTool: patch.currentTool } : {}),
          ...(patch?.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
        });
      }
    } catch {
      /* 工人已被终态回收时忽略运行态遥测更新 */
    }
    this.eventBridge.emitStreamEvent({
      type: "governance_ephemeral_worker_status",
      data: {
        rootGraphId: req.domain.rootGraphId,
        branchId: req.domain.branchId,
        orderId: req.orderId,
        stepId: req.stepId,
        workerId: req.workerId,
        prefabId: req.spec.prefabId,
        label: req.spec.label,
        status,
        ...(patch?.currentTool !== undefined ? { currentTool: patch.currentTool } : {}),
        ...(patch?.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
        at: this.now(),
      },
    });
  }

  private resolveFallbackModel(
    primaryProvider: string | undefined,
    primaryModel: string | undefined,
  ): { provider?: string; model: string } | undefined {
    const same = (p: string | undefined, m: string | undefined): boolean =>
      (p ?? "").trim().toLowerCase() === (primaryProvider ?? "").trim().toLowerCase() &&
      (m ?? "").trim() === (primaryModel ?? "").trim();

    if (Array.isArray(this.deps.fallbackModels)) {
      for (const spec of this.deps.fallbackModels) {
        const normalized = normalizeFallbackSpec(spec, primaryProvider);
        if (normalized && !same(normalized.provider, normalized.model)) return normalized;
      }
    }
    const asst = this.deps.resolveGovernanceModel?.({ role: "assistant" });
    if (asst?.ok && asst.modelId.trim() && !same(asst.providerId, asst.modelId)) {
      return {
        ...(asst.providerId.trim() ? { provider: asst.providerId.trim() } : {}),
        model: asst.modelId.trim(),
      };
    }
    const cmdDef = this.deps.getCommanderDefault?.();
    if (cmdDef?.modelId?.trim() && !same(cmdDef.providerId, cmdDef.modelId)) {
      return {
        ...(cmdDef.providerId.trim() ? { provider: cmdDef.providerId.trim() } : {}),
        model: cmdDef.modelId.trim(),
      };
    }
    return undefined;
  }

  private shouldTryFallback(
    errorText: string,
    cost: { inputTokens?: number; outputTokens?: number } | undefined,
    timedOut: boolean,
    explicitAbort: boolean,
  ): boolean {
    if (explicitAbort) return false;
    const zeroTokens = (cost?.inputTokens ?? 0) === 0 && (cost?.outputTokens ?? 0) === 0;
    const isTimeout = timedOut || /request_timeout|timed?\s*out/i.test(errorText);
    return zeroTokens || isTimeout || isRateLimitOrQuotaErrorText(errorText);
  }

  async execute(req: EphemeralStepExecutionRequest): Promise<EphemeralStepExecutionResult> {
    const actor = ephemeralActorOf(req);
    const startedAt = this.now();
    const { node, effectiveProvider, effectiveModel } = this.compileEphemeralNode(req);

    const mainWorkspaceDir = this.deps.workspaceDir();
    const isExternalAgent = node.config.externalAgent?.enabled === true;
    const isExternalWritable = isExternalAgent && node.config.externalAgent?.sandboxMode !== "read-only";
    const isWritable = isExternalWritable
      ? true
      : req.writable !== undefined
        ? req.writable
        : node.config.toolMode !== "none" && node.config.toolMode !== "readonly";
    const hasUpstreams = Boolean(req.upstreamRunIds && req.upstreamRunIds.length > 0);
    const shouldAllocateWorktree =
      Boolean(req.worktreePool) &&
      (isWritable || hasUpstreams) &&
      req.worktreePool!.isEligible(mainWorkspaceDir);

    let lease: EphemeralWorktreeLeaseLike | null = null;
    if (shouldAllocateWorktree && req.worktreePool) {
      lease = await req.worktreePool.allocate({
        runId: req.runId,
        orderId: req.orderId,
        stepId: req.stepId,
        attempt: req.attempt,
        ...(hasUpstreams ? { upstreamRunIds: req.upstreamRunIds } : {}),
        ...(req.orderIds?.length ? { orderIds: req.orderIds } : {}),
        ...(req.spec.ownedPaths?.length ? { ownedPaths: req.spec.ownedPaths } : {}),
      });
    }

    const execWorkspaceDir = lease?.worktreePath ?? mainWorkspaceDir;
    const timeoutMs = Math.max(1_000, req.timeoutMs ?? this.deps.turnBudgetMs ?? 180_000);
    let activeAbort = new AbortController();
    this.sessionPool.addAbortController(req.orderId, activeAbort);
    let timedOut = false;
    let activeTimer: ReturnType<typeof setTimeout> = setTimeout(() => {
      timedOut = true;
      activeAbort.abort();
    }, timeoutMs);
    activeTimer.unref?.();

    this.emitWorkerStatus(req, "working", {
      currentTool: null,
      ...(lease ? { worktreePath: lease.worktreePath } : {}),
    });
    this.eventBridge.emitStreamEvent({
      type: "governance_turn_started",
      data: {
        rootGraphId: req.domain.rootGraphId,
        branchId: req.domain.branchId,
        orderId: req.orderId,
        actor,
        attempt: req.attempt,
        model: effectiveModel ?? null,
        provider: effectiveProvider ?? null,
        workerId: req.workerId,
        label: req.spec.label,
        ephemeral: true,
        ...(lease ? { worktreePath: lease.worktreePath } : {}),
        at: startedAt,
      },
    });

    const baseHooks = this.eventBridge.createCommanderStreamHooks(req.domain, req.orderId, actor, {
      workerId: req.workerId,
      ephemeral: true,
    });
    const traceCollector = createEphemeralTraceCollector({
      runId: req.runId,
      nodeUid: req.workerId,
      now: this.now,
    });
    const hooks: NodeHooksV2 = {
      ...baseHooks,
      onToolTrace: (t) => {
        traceCollector.onToolTrace(t);
        return baseHooks.onToolTrace?.(t);
      },
      onToolStart: (p) => {
        traceCollector.onToolStart(p);
        this.emitWorkerStatus(req, "working", { currentTool: p.toolName });
        baseHooks.onToolStart?.(p);
      },
      onToolFinish: (p) => {
        traceCollector.onToolFinish(p);
        this.emitWorkerStatus(req, "working", { currentTool: null });
        baseHooks.onToolFinish?.(p);
      },
    };

    const execCtx: ExecutorCreateContextV2 = {
      workspaceDir: execWorkspaceDir,
      graphId: req.domain.rootGraphId,
      runId: req.runId,
      branchId: req.domain.branchId,
    };

    let executor: Awaited<ReturnType<GovernanceRuntimeDeps["executorFactory"] extends () => infer F ? F extends { create: (...a: never[]) => infer R } ? () => R : never : never>> | undefined;
    let outcome = "ok";
    let inputTokens = 0;
    let outputTokens = 0;
    let estimatedUsd = 0;

    try {
      const promptInput = buildEphemeralPrompt(req);
      let execResult = await runWithPathSandboxWriteAllowlist(
        execWorkspaceDir,
        req.spec.ownedPaths,
        async () => {
          executor = await this.deps.executorFactory().create(node, execCtx);
          return executor.execute({
            node,
            ...(req.taskMaterials?.length ? { taskMaterials: [...req.taskMaterials] } : {}),
            input: promptInput,
            entry: 1,
            blackboardSlice: {},
            cwd: execWorkspaceDir,
            signal: activeAbort.signal,
            hooks,
          });
        },
      );

      const primaryError = execResult.error && execResult.error.length > 0 ? execResult.error : undefined;
      const explicitAbort = activeAbort.signal.aborted && !timedOut;
      if (!isExternalAgent && primaryError && this.shouldTryFallback(primaryError, execResult.cost, timedOut, explicitAbort)) {
        const fb = this.resolveFallbackModel(effectiveProvider, effectiveModel);
        const preDiff = lease && req.worktreePool
          ? (await req.worktreePool.collectDiffSummary(lease.runId).catch(() => null))
          : null;
        if (fb && !preDiff?.hasChanges) {
          try { executor?.dispose(); } catch { /* ignore */ }
          executor = undefined;
          const primaryLabel = `${effectiveProvider ?? "default"}/${effectiveModel ?? "default"}`;
          const fbLabel = `${fb.provider ?? "default"}/${fb.model}`;
          this.eventBridge.onTurnEvent({
            domain: req.domain,
            orderId: req.orderId,
            attempt: req.attempt,
            lease: 0,
            actor,
            at: this.now(),
            type: "tool",
            tool: "model-fallback",
            ok: true,
            durationMs: Math.max(0, this.now() - startedAt),
            wrote: false,
            actionId: `${primaryLabel}->${fbLabel}`,
            error: primaryError.slice(0, 160),
          });
          if (timedOut) {
            clearTimeout(activeTimer);
            this.sessionPool.removeAbortController(req.orderId, activeAbort);
            timedOut = false;
            activeAbort = new AbortController();
            this.sessionPool.addAbortController(req.orderId, activeAbort);
            activeTimer = setTimeout(() => {
              timedOut = true;
              activeAbort.abort();
            }, timeoutMs);
            activeTimer.unref?.();
          }
          const fbConfig: NodeConfig = {
            ...node.config,
            ...(fb.provider ? { provider: fb.provider } : {}),
            model: fb.model,
          };
          const fbNode: CompiledNodePlan = {
            ...node,
            config: fbConfig,
            configHash: computeConfigHash(fbConfig, node.primitive),
          };
          execResult = await runWithPathSandboxWriteAllowlist(
            execWorkspaceDir,
            req.spec.ownedPaths,
            async () => {
              executor = await this.deps.executorFactory().create(fbNode, execCtx);
              return executor.execute({
                node: fbNode,
                ...(req.taskMaterials?.length ? { taskMaterials: [...req.taskMaterials] } : {}),
                input: promptInput,
                entry: 1,
                blackboardSlice: {},
                cwd: execWorkspaceDir,
                signal: activeAbort.signal,
                hooks,
              });
            },
          );
        }
      }

      if (execResult.cost) {
        inputTokens = execResult.cost.inputTokens ?? 0;
        outputTokens = execResult.cost.outputTokens ?? 0;
        estimatedUsd = Number.isFinite(execResult.cost.estimatedUsd) ? execResult.cost.estimatedUsd : 0;
      }

      const failed = Boolean(execResult.error && execResult.error.length > 0);
      if (failed) {
        outcome = timedOut ? "timeout" : execResult.error === "aborted" ? "aborted" : "error";
      }

      let diffSummary: EphemeralWorktreeDiffLike | undefined;
      let keepWorktree = Boolean(lease);
      if (lease && req.worktreePool) {
        try {
          diffSummary = (await req.worktreePool.collectDiffSummary(lease.runId)) ?? undefined;
        } catch {
          diffSummary = undefined;
        }
        // 只读临时核查员或失败的零改动运行必须清理空工作树，避免污染 worktreeLeases 与整单摘要。
        if ((!isWritable || failed) && !diffSummary?.hasChanges) {
          keepWorktree = false;
          await req.worktreePool.discard(lease.runId).catch(() => undefined);
        } else if (!failed) {
          req.worktreePool.markCompleted?.(lease.runId);
        }
      }

      const content = typeof execResult.content === "string" ? execResult.content : "";
      const assuranceReport = traceCollector.finalize({
        workspaceDir: mainWorkspaceDir,
        ...(diffSummary ? { diffSummary } : {}),
        ...(req.upstreamArtifacts?.length ? { upstreamArtifacts: req.upstreamArtifacts } : {}),
        ...(execResult.verdict !== undefined ? { resultVerdict: execResult.verdict } : {}),
        ...(execResult.exitCode !== undefined ? { resultExitCode: execResult.exitCode } : {}),
        nowTs: this.now(),
      });
      const mergedSpec: Record<string, unknown> | undefined =
        execResult.spec || assuranceReport.verificationEvidence
          ? {
              ...(execResult.spec ?? {}),
              ...(assuranceReport.verificationEvidence
                ? { verificationEvidence: assuranceReport.verificationEvidence }
                : {}),
            }
          : undefined;
      const outputPayload: { content: string; [k: string]: unknown } = {
        content,
        ...(execResult.verdict !== undefined ? { verdict: execResult.verdict } : {}),
        ...(execResult.reason !== undefined ? { reason: execResult.reason } : {}),
        ...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
        ...(mergedSpec ? { spec: mergedSpec } : {}),
        ...(keepWorktree && lease ? { worktreeRunId: lease.runId, worktreePath: lease.worktreePath } : {}),
        ...(diffSummary ? { diffSummary } : {}),
        ...(assuranceReport.verificationEvidence ? { verificationEvidence: assuranceReport.verificationEvidence } : {}),
        assurance: assuranceReport.assurance,
      };

      let archivedEntry: number | undefined;
      if (req.archiveSlot === true) {
        try {
          const rec = await this.deps.archive().recordEntry(req.domain.rootGraphId, req.domain.branchId, {
            nodeUid: req.workerId,
            branchId: req.domain.branchId,
            runId: req.runId,
            timestamp: this.now(),
            status: failed ? "failed" : "completed",
            inputsByEdge: {},
            blackboardReadVersions: {},
            inputHash: sha256Hex(canonicalJson({ prompt: promptInput, actionId: req.actionId })),
            configHash: node.configHash,
            output: {
              content,
              ...(execResult.verdict !== undefined ? { verdict: execResult.verdict } : {}),
              ...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
              ...(mergedSpec ? { spec: mergedSpec } : {}),
            },
            artifactRefs: assuranceReport.artifactRefs,
            toolTraceIds: assuranceReport.toolTraceIds,
            assurance: assuranceReport.assurance,
            ...(execResult.cost ? { cost: execResult.cost } : {}),
          });
          archivedEntry = rec.entry;
        } catch {
          /* 归档失败由上层宿主回退处理 */
        }
      }

      this.emitWorkerStatus(req, failed ? "idle" : "done", {
        currentTool: null,
        ...(keepWorktree && lease ? { worktreePath: lease.worktreePath } : { worktreePath: null }),
      });

      return {
        status: failed ? "failed" : "completed",
        runId: req.runId,
        workerId: req.workerId,
        output: outputPayload,
        content,
        ...(failed ? { error: execResult.error } : {}),
        ...(execResult.cost ? { cost: execResult.cost } : {}),
        ...(keepWorktree && lease ? { worktreeRunId: lease.runId, worktreePath: lease.worktreePath } : {}),
        ...(diffSummary ? { diffSummary } : {}),
        toolTraceIds: assuranceReport.toolTraceIds,
        artifactRefs: assuranceReport.artifactRefs,
        assurance: assuranceReport.assurance,
        ...(assuranceReport.verificationEvidence ? { verificationEvidence: assuranceReport.verificationEvidence } : {}),
        ...(archivedEntry !== undefined ? { archivedEntry } : {}),
      };
    } catch (err) {
      outcome = timedOut ? "timeout" : "error";
      const message = err instanceof Error ? err.message : String(err);
      let keepWorktree = false;
      if (lease && req.worktreePool) {
        const catchDiff = await req.worktreePool.collectDiffSummary(lease.runId).catch(() => null);
        if (isWritable && catchDiff?.hasChanges) {
          keepWorktree = true;
        } else {
          await req.worktreePool.discard(lease.runId).catch(() => undefined);
        }
      }
      this.emitWorkerStatus(req, "idle", { currentTool: null, ...(!keepWorktree ? { worktreePath: null } : {}) });
      return {
        status: "failed",
        runId: req.runId,
        workerId: req.workerId,
        output: { content: "" },
        content: "",
        error: message,
        ...(keepWorktree && lease ? { worktreeRunId: lease.runId, worktreePath: lease.worktreePath } : {}),
      };
    } finally {
      clearTimeout(activeTimer);
      this.sessionPool.removeAbortController(req.orderId, activeAbort);
      const finishedAt = this.now();
      this.eventBridge.emitStreamEvent({
        type: "governance_turn_finished",
        data: {
          rootGraphId: req.domain.rootGraphId,
          branchId: req.domain.branchId,
          orderId: req.orderId,
          actor,
          outcome,
          inputTokens,
          outputTokens,
          estimatedUsd,
          durationMs: Math.max(0, finishedAt - startedAt),
          workerId: req.workerId,
          ephemeral: true,
          at: finishedAt,
        },
      });
      try {
        executor?.dispose();
      } catch {
        /* ignore */
      }
    }
  }
}
