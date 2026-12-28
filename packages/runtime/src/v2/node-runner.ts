/**
 * @calcite/runtime v2 —— 单节点 9 步执行管线、缓存/Pin 复用、Retry/超时、合同与验收校验、钩子构建。
 */
import {
  canonicalJson,
  redactErrorSecrets,
  sha256Hex,
  type ArtifactRef,
  type AttentionEdgeScore,
  type GateDecision,
  type GateRequest,
  type NodeExecutorV2,
  type NodeHooksV2,
  type NodeRequestV2,
  type NodeResultV2,
  type SlotEntryRecord,
  type ToolTraceRecord,
} from "@calcite/contract";
import { StalenessEngine } from "@calcite/archive";
import { applyExposedParamsToConfig } from "../param-interpolation.ts";
import {
  evaluateFanoutPolicy,
  executeFlowLoopParallelMap,
  executeParallelFanout,
} from "./fanout-policy.ts";
import {
  aggregateAttachments,
  aggregateBundleItems,
  aggregateInput,
  aggregatePortInputs,
  extractIncomingParamSocketOverrides,
  formatInput,
  readBlackboardSlice,
  resolveTriggerSourceResult,
  sourceContent,
  upstreamVerifiedContent,
} from "./input-assembler.ts";
import {
  buildAcceptanceRepairInput,
  buildArtifactIndex,
  buildContractRepairInput,
  buildHooks,
  classifyError,
  enforceAcceptance,
  toTraceLines,
  validateJsonSchemaValue,
  validateOutputContract,
} from "./node-runner-contracts.ts";
import { markPruned, routeNode } from "./scheduler-loop.ts";
import { isCacheBypassNode } from "./persistent-loop.ts";
import { applyQuotaLoop, computeDelivery, writeSinkDelivery } from "./slot-committer.ts";
import {
  compare,
  pinDeliveryContent,
  sleep,
  type IncomingPayload,
  type NodeRT,
  type RuntimeV2Host,
  type SlotEntryWithTaskKey,
} from "./types.ts";
import { captureNodeSnapshot } from "./worktree-batch.ts";

export {
  buildAcceptanceRepairInput,
  buildArtifactIndex,
  buildContractRepairInput,
  buildHooks,
  classifyError,
  enforceAcceptance,
  toTraceLines,
  validateJsonSchemaValue,
  validateOutputContract,
};

export async function executeNode(host: RuntimeV2Host, rt: NodeRT): Promise<void> {
  const uid = rt.plan.uid;
  const config = rt.plan.config;
  const inputOnly = host.isManagedInput(uid);

  // Step 1a：Mute 静音截断
  if (rt.plan.execMode === "mute") {
    markPruned(host, rt, "mute");
    return;
  }

  // Step 1b：Pin（REJECT 回流本轮临时挂起）
  const slot = host.archive.getSlotMeta(host.graphId, host.branchId, uid);
  if (slot.pin?.pinned && !rt.pinSuspended) {
    const payload = slot.pin.payload;
    const content = pinDeliveryContent(payload);
    const result: NodeResultV2 = {
      content,
      ...(payload.verdict !== undefined ? { verdict: payload.verdict } : {}),
      ...(payload.route !== undefined ? { route: payload.route } : {}),
      ...(payload.plan !== undefined ? { plan: payload.plan } : {}),
      ...(payload.spec !== undefined ? { spec: payload.spec } : {}),
    };
    host.emit("node_pinned_hit", uid, undefined, { entry: slot.latestEntry });
    await serveWithoutExecutor(host, rt, result, {
      statusOverride: "completed",
      skipRecord: false,
      entryLabel: "pin",
    });
    rt.pinSuspended = false;
    return;
  }

  // Step 1c：Bypass 旁路直通
  if (!inputOnly && rt.plan.execMode === "bypass") {
    const content = aggregateInput(host, rt);
    const bypassAttachments = aggregateAttachments(host, rt);
    const bypassBundles = aggregateBundleItems(host, rt);
    host.emit("node_bypassed", uid);
    await serveWithoutExecutor(host, 
      rt,
      {
        content,
        ...(bypassAttachments.length > 0 ? { attachments: bypassAttachments } : {}),
        ...(bypassBundles.length > 0 ? { bundleItems: bypassBundles } : {}),
      },
      { statusOverride: "bypassed", skipRecord: false, entryLabel: "bypass" },
    );
    return;
  }

  // Step 1d：fresh cache 命中（零费用复用）；任务缓存键不一致或常驻服务节点（W29）绝不复用。
  if (
    host.partial.nodesReusedFromSlot.includes(uid) &&
    !rt.forceReady &&
    !isCacheBypassNode(rt.plan)
  ) {
    const latest = host.latestEntry(uid);
    if (
      latest &&
      (latest.status === "completed" || latest.status === "bypassed") &&
      (inputOnly || host.taskKeyMatches(uid, latest))
    ) {
      host.emit("node_cache_hit", uid, undefined, {
        entry: latest.entry,
        savedUsd: latest.cost?.estimatedUsd ?? 0,
      });
      await reuseFromEntry(host, rt, latest);
      return;
    }
  }

  if (inputOnly) {
    throw new Error(`上游节点 ${uid} 无可用留档，无法仅运行所选节点。请先补齐输入或选择连同上游执行。`);
  }

  // Step 2：入口输入 / 黑板切片 / 双哈希
  // entry 号以分支归档为准：同一分支的新一轮运行不能从 1 重新计数，
  // 否则 node_started 会写 1、node_completed/state.json 却写 2。
  const priorEntry = host.archive.getSlotMeta(host.graphId, host.branchId, uid).latestEntry ?? 0;
  rt.entryCount = Math.max(rt.entryCount + 1, priorEntry + 1);
  const entry = rt.entryCount;
  const inputsByEdge = Object.fromEntries(rt.pending);
  const extraRuleBlackboardKeys = (config.bundleOps?.rules ?? [])
    .map((r) => (r?.source === "blackboard" && typeof r.blackboardKey === "string" ? r.blackboardKey.trim() : ""))
    .filter(Boolean);
  const rawStateOps = config.script?.systemOp === "state_patch" && Array.isArray(config.script.systemParams?.stateOps)
    ? (config.script.systemParams.stateOps as Array<{ key?: unknown; value?: unknown }>)
    : [];
  const extraStatePatchKeys: string[] = [];
  for (const op of rawStateOps) {
    if (typeof op?.key === "string" && op.key.trim()) extraStatePatchKeys.push(op.key.trim());
    if (typeof op?.value === "string" && op.value.startsWith("$blackboard.")) {
      const refKey = op.value.slice("$blackboard.".length).split(".")[0]?.trim();
      if (refKey) extraStatePatchKeys.push(refKey);
    }
  }
  const extraKnowledgeNamespaceKeys: string[] = [];
  if (config.knowledge?.scopeMode === "namespace" && typeof config.knowledge.namespaceKey === "string") {
    for (const m of config.knowledge.namespaceKey.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)) {
      if (m[1]) extraKnowledgeNamespaceKeys.push(m[1]);
    }
  }
  const effectiveBlackboardReads = Array.from(
    new Set([
      ...config.blackboardReads,
      ...(config.stateBinding?.messagesKey ? [config.stateBinding.messagesKey] : []),
      ...(config.stateBinding?.readKeys ?? []),
      ...(config.toolNode?.messagesKey ? [config.toolNode.messagesKey] : []),
      ...(config.gate?.editableStateKeys ?? []),
      ...(config.interrupt?.editableStateKeys ?? []),
      ...extraRuleBlackboardKeys,
      ...extraStatePatchKeys,
      ...extraKnowledgeNamespaceKeys,
    ]),
  );
  let blackboard = readBlackboardSlice(host, effectiveBlackboardReads);
  const blackboardVersions = Object.fromEntries(
    effectiveBlackboardReads.map((key) => [key, blackboard[key]?.version ?? 0]),
  );
  const contentMap = Object.fromEntries(
    Object.entries(inputsByEdge).map(([edgeId, payload]) => [edgeId, payload.content]),
  );
  const hashAttachments =
    rt.plan.primitive === "source" && rt.plan.config.source?.attachments?.length
      ? rt.plan.config.source.attachments
      : aggregateAttachments(host, rt);
  const inputHash = StalenessEngine.computeInputHash(
    contentMap,
    blackboardVersions,
    hashAttachments,
    { workspaceDir: host.archive.workspaceDir, graphId: host.graphId },
  );

  let input: string;
  let attentionScores: Record<string, AttentionEdgeScore> | undefined;
  const hasRejectPending = [...rt.pending.values()].some((p) => p.edgeKind === "reject");
  if (rt.forceReady && hasRejectPending) {
    input =
      `[原始任务]\n${rt.lastOriginalInput}\n\n` +
      `[被验收的产出]\n${rt.lastProducedOutput ?? ""}\n\n` +
      `[验收打回理由]\n${rt.lastRejectReason ?? ""}`;
  } else {
    input = formatInput(host, rt);
    if (config.attentionJoin?.enabled && rt.pending.size >= 2 && host.deps.attentionEvaluator) {
      const edgeInputs = [...rt.pending.keys()]
        .sort(compare)
        .map((edgeId) => {
          const payload = rt.pending.get(edgeId)!;
          const fromLabel = host.plan.nodes[payload.fromNodeUid]?.config.label?.trim() || payload.fromNodeUid;
          return {
            edgeId,
            fromNodeUid: payload.fromNodeUid,
            fromLabel,
            content: payload.content,
          };
        });
      const nodeQuery = [
        config.attentionJoin.query?.trim(),
        config.label?.trim(),
        config.persona?.trim()?.slice(0, 400),
      ]
        .filter(Boolean)
        .join("\n");
      try {
        const attRes = await host.deps.attentionEvaluator({
          query: nodeQuery,
          inputs: edgeInputs,
          config: config.attentionJoin,
          signal: host.abort.signal,
        });
        if (attRes.ok && Object.keys(attRes.attentionScores).length > 0) {
          input = attRes.aggregatedInput;
          attentionScores = attRes.attentionScores;
          host.emit("node_attention_applied", uid, undefined, {
            origTotalChars: attRes.origTotalChars,
            keptTotalChars: attRes.keptTotalChars,
            savedPct: attRes.savedPct,
            latencyMs: attRes.latencyMs,
            summary: attRes.summary,
            attentionScores: attRes.attentionScores,
          });
        }
      } catch {
        /* 注意力打分异常时静默降级为原始拼接，确保流程稳健 */
      }
    }
    rt.lastOriginalInput = input;
  }

  // Step 3：标记运行态并发射统一 node_started（覆盖 source / sink / parallel_map / 常规执行器）+ 工作区前置快照
  rt.status = "running";
  host.emit("node_started", uid, undefined, { entry });
  const cwd = rt.worktree?.dir ?? host.archive.workspaceDir;
  const fanoutDecision = evaluateFanoutPolicy(config);
  if (fanoutDecision.action === "warn_single_node_fallback" && fanoutDecision.eventType && fanoutDecision.payload) {
    host.emit(fanoutDecision.eventType, uid, undefined, fanoutDecision.payload);
  }
  let snapBefore: string | undefined;
  let snapAfter: string | undefined;
  const traces: ToolTraceRecord[] = [];
  let result!: NodeResultV2;
  try {
    if (config.snapshotBeforeRun && host.deps.vcs) {
      snapBefore = await captureNodeSnapshot(host, rt, "before", cwd);
    }

    // Step 4：执行（source / sink 为纯边界，或 executors 驱动）+ Retry + W30 节点级 interrupt
    const hooks = buildHooks(host, rt, entry, traces);
  const commitStatePatch = async (patch: Record<string, unknown> | undefined): Promise<void> => {
    if (!patch) return;
    for (const [key, rawVal] of Object.entries(patch)) {
      if (!key || key.includes("\0")) continue;
      const isForceReplace =
        rawVal !== null &&
        typeof rawVal === "object" &&
        !Array.isArray(rawVal) &&
        (rawVal as { __calciteStateOp?: unknown }).__calciteStateOp === "replace" &&
        "value" in (rawVal as Record<string, unknown>);
      const val = isForceReplace ? (rawVal as { value: unknown }).value : rawVal;
      const reducer = isForceReplace ? "replace" : host.plan.blackboard?.[key]?.reducer;
      const writeOpts =
        reducer || host.threadId
          ? { ...(reducer ? { reducer } : {}), ...(host.threadId ? { threadId: host.threadId } : {}) }
          : undefined;
      const written = await host.archive.writeBlackboard(
        host.graphId,
        host.branchId,
        key,
        val,
        uid,
        writeOpts,
      );
      host.emit("blackboard_written", uid, undefined, {
        key,
        value: written.value ?? val,
        version: written.version,
        updatedBy: uid,
      });
    }
  };
  let preInterruptedResult: NodeResultV2 | undefined;
  let inputEditedByInterrupt = false;
  if (config.interrupt?.before === true && hooks.askGate) {
    const editKeys = config.interrupt.editableStateKeys ?? [];
    const snapBB = host.archive.readBlackboard(
      host.graphId,
      host.branchId,
      host.threadId ? { threadId: host.threadId } : undefined,
    );
    const currentState =
      editKeys.length > 0
        ? Object.fromEntries(editKeys.map((k) => [k, snapBB[k]?.value]))
        : undefined;
    const prevStatus = rt.status;
    rt.status = "waiting";
    const beforeDecision = await hooks.askGate({
      id: `interrupt-before-${uid}-${entry}-${host.now().toString(36)}`,
      graphId: host.graphId,
      runId: host.runId,
      branchId: host.branchId,
      nodeUid: uid,
      entry,
      prompt: (config.interrupt.promptTemplate ?? `节点 ${config.label || uid} 执行前中断：请确认或修改入参后放行。`)
        .replaceAll("{nodeUid}", uid)
        .replaceAll("{input}", input),
      currentPayload: input,
      allowEditPayload: config.interrupt.allowEditPayload !== false,
      interruptPhase: "before",
      ...(editKeys.length > 0 ? { editableStateKeys: editKeys, currentState } : {}),
      requestedAt: host.now(),
    });
    rt.status = prevStatus;
    if (beforeDecision.editedState) {
      await commitStatePatch(beforeDecision.editedState);
      blackboard = readBlackboardSlice(host, effectiveBlackboardReads);
    }
    if (beforeDecision.action === "reject") {
      preInterruptedResult = {
        content: "",
        verdict: "REJECT",
        reason: beforeDecision.reason ?? "节点前置中断被人工打回",
      };
    } else if (beforeDecision.editedPayload !== undefined) {
      input = beforeDecision.editedPayload;
      inputEditedByInterrupt = true;
    }
  }
  if (preInterruptedResult !== undefined) {
    result = preInterruptedResult;
  } else if (rt.plan.primitive === "source") {
    if (rt.plan.config.trigger) {
      result = resolveTriggerSourceResult(host, rt, input);
    } else if (
      rt.plan.config.source?.mode === "web" ||
      (rt.plan.config.source?.mode === "media" && rt.plan.config.source.video?.enabled === true)
    ) {
      result = await runExecutor(host, rt, {
        input,
        entry,
        cwd,
        blackboard,
        hooks,
        traces,
      });
    } else {
      const sourceAttachments = rt.plan.config.source?.attachments;
      const textContent = sourceContent(host, rt, input);
      const outPorts = rt.plan.config.ports?.outputs ?? [];
      const hasBoardSplit =
        outPorts.some((p) => p.id === "image") && outPorts.some((p) => p.id === "semantics");
      result = {
        content: textContent,
        ...(sourceAttachments && sourceAttachments.length > 0
          ? { attachments: sourceAttachments }
          : {}),
        ...(hasBoardSplit
          ? {
              portOutputs: {
                image: {
                  content: "",
                  dataType: "image",
                  attachments: sourceAttachments ? [...sourceAttachments] : [],
                },
                semantics: {
                  content: textContent,
                  dataType: "text",
                  attachments: [],
                },
              },
            }
          : {}),
      };
    }
  } else if (rt.plan.primitive === "sink") {
    const sinkAttachments = aggregateAttachments(host, rt);
    const sinkBundles = aggregateBundleItems(host, rt);
    result = {
      content: input,
      ...(sinkAttachments.length > 0 ? { attachments: sinkAttachments } : {}),
      ...(sinkBundles.length > 0 ? { bundleItems: sinkBundles } : {}),
    };
  } else {
    const parallelLoopRes =
      rt.plan.config.flowLoop?.executionMode === "parallel_map"
        ? await executeFlowLoopParallelMap(host, rt, {
            input,
            cwd,
            portInputs: aggregatePortInputs(host, rt),
          })
        : undefined;
    if (parallelLoopRes !== undefined) {
      result = parallelLoopRes;
    } else {
      result = await runExecutor(host, rt, {
        input,
        entry,
        cwd,
        blackboard,
        hooks,
        traces,
        ...(inputEditedByInterrupt ? { inputEditedByInterrupt: true } : {}),
      });
    }
  }
  rt.forceReady = false;

  // Step 5：运行时输出契约强校验 + RT-1 有界并行扇出 + W30 原子 statePatch 归并 + 节点后置 interrupt
  if (!result.error) validateOutputContract(rt, result);
  if (!result.error && fanoutDecision.action === "execute_parallel_fanout") {
    result = await executeParallelFanout(host, rt, result, {
      cwd,
      entry,
      blackboard,
      hooks,
    });
  }
  if (!result.error && result.statePatch) {
    await commitStatePatch(result.statePatch);
  }
  if (!result.error && config.stateBinding?.writeKey && result.content) {
    await commitStatePatch({ [config.stateBinding.writeKey]: result.content });
  }
  if (config.interrupt?.after === true && !result.error && hooks.askGate) {
    const editKeys = config.interrupt.editableStateKeys ?? [];
    const snapBB = host.archive.readBlackboard(
      host.graphId,
      host.branchId,
      host.threadId ? { threadId: host.threadId } : undefined,
    );
    const currentState =
      editKeys.length > 0
        ? Object.fromEntries(editKeys.map((k) => [k, snapBB[k]?.value]))
        : undefined;
    const prevStatus = rt.status;
    rt.status = "waiting";
    const afterDecision = await hooks.askGate({
      id: `interrupt-after-${uid}-${entry}-${host.now().toString(36)}`,
      graphId: host.graphId,
      runId: host.runId,
      branchId: host.branchId,
      nodeUid: uid,
      entry,
      prompt: (config.interrupt.promptTemplate ?? `节点 ${config.label || uid} 执行后中断：请审阅或修改产出后放行。`)
        .replaceAll("{nodeUid}", uid)
        .replaceAll("{input}", result.content),
      currentPayload: result.content,
      allowEditPayload: config.interrupt.allowEditPayload !== false,
      interruptPhase: "after",
      ...(editKeys.length > 0 ? { editableStateKeys: editKeys, currentState } : {}),
      requestedAt: host.now(),
    });
    rt.status = prevStatus;
    if (afterDecision.editedState) {
      await commitStatePatch(afterDecision.editedState);
    }
    if (afterDecision.action === "reject") {
      result = {
        ...result,
        verdict: "REJECT",
        reason: afterDecision.reason ?? "节点后置中断被人工打回",
      };
    } else {
      if (afterDecision.editedPayload !== undefined) {
        result = { ...result, content: afterDecision.editedPayload };
      }
      if (afterDecision.action === "route" && afterDecision.route) {
        result = { ...result, route: afterDecision.route };
      }
    }
  }

    // Step 6：dispose（Worktree）→ after 快照 → merge / release
    const executor = host.executors.get(uid);
    if (rt.worktree && executor) {
      // P1-19：Windows 下必须先释放目录句柄再合并/删除 worktree。
      try {
        executor.dispose();
      } catch {
        /* 继续合并 */
      }
      host.executors.delete(uid);
    }
    if (snapBefore && host.deps.vcs) {
      snapAfter = await captureNodeSnapshot(host, rt, "after", cwd);
    }
    if (rt.worktree && host.deps.vcs) {
      const vcs = host.deps.vcs;
      const handle = rt.worktree;
      await host.withMergeLock(async () => {
        const merge = await vcs.mergeWorktree(host.archive.workspaceDir, handle);
        if (!merge.ok) {
          host.emit("worktree_merge_conflict", uid, undefined, {
            conflicts: merge.conflicts ?? [],
          });
          if (host.deps.supervisor?.askConflictResolution) {
            await host.deps.supervisor.askConflictResolution({
              nodeUid: uid,
              conflicts: merge.conflicts ?? [],
              worktreeDir: handle.dir,
            });
            rt.worktree = undefined;
          } else {
            if (result.error === undefined) {
              result.error = `worktree_merge_conflict: ${(merge.conflicts ?? []).join(", ")}`;
            }
            rt.worktree = undefined;
            await vcs.releaseWorktree(host.archive.workspaceDir, handle);
          }
        } else {
          rt.worktree = undefined;
          await vcs.releaseWorktree(host.archive.workspaceDir, handle);
        }
      });
    }
  } finally {
    if (rt.worktree && host.deps.vcs) {
      const leakedHandle = rt.worktree;
      rt.worktree = undefined;
      const leftoverExecutor = host.executors.get(uid);
      if (leftoverExecutor) {
        try {
          leftoverExecutor.dispose();
        } catch {
          /* 忽略 dispose 异常 */
        }
        host.executors.delete(uid);
      }
      try {
        await host.deps.vcs.releaseWorktree(host.archive.workspaceDir, leakedHandle);
      } catch {
        /* 释放失败不掩盖原始异常 */
      }
    }
  }

  // Step 7：逐字验收 + 配额累计循环 + 产物落盘 + 四目 assurance（W21-8：先收集真实 artifactRefs & artifactIndex 再评定）
  const traceLines = toTraceLines(host, uid, entry, traces, result.testCounts);
  if (!result.error) enforceAcceptance(host, rt, result, traceLines);
  if (!result.error) applyQuotaLoop(host, rt, result);

  const delivery = computeDelivery(host, rt, result);
  const artifactRefs: ArtifactRef[] = [];
  let sinkArtifactHandled = false;
  if (rt.plan.primitive === "sink" && result.error === undefined) {
    sinkArtifactHandled = true;
    const sinkOutcome = await writeSinkDelivery(host, rt, delivery, entry);
    artifactRefs.push(...sinkOutcome.artifactRefs);
    if (!sinkOutcome.ok) {
      result.error = sinkOutcome.error ?? "产物写入失败";
    }
  }

  const nowTs = host.now();
  const artifactIndex = buildArtifactIndex(host, artifactRefs, inputsByEdge, nowTs);
  const hasOkTrace = traceLines.some((t) => t.status === "ok");
  const evalArtifactRefs: ArtifactRef[] = [...artifactRefs];
  if (evalArtifactRefs.length === 0 && hasOkTrace) {
    for (const info of Object.values(artifactIndex)) {
      if (info.producerNodeUid !== uid) {
        evalArtifactRefs.push({
          path: info.path,
          version: info.version,
          producerNodeUid: info.producerNodeUid,
        });
      }
    }
  }
  const assurance = host.assurance.evaluate(
    {
      nodeUid: uid,
      entry,
      timestamp: nowTs,
      toolTraceIds: traceLines.map((trace) => trace.id),
      artifactRefs: evalArtifactRefs,
    },
    traceLines,
    artifactIndex,
  );

  // P0 Bug #1：线性图（无 reject 出边）中的 script 执行失败不得被误吞为“缺少可用的 reject 边，无法回流”。
  // 当节点无 reject 出边且属于 script 原语失败（或带非零 exitCode）时，将真实失败原因提升为 result.error；
  // 保留 verifier/judge 无 reject 边时的原有 missing_reject_edge 行为。
  let scriptFailureCode: string | undefined;
  const hasConditionalForRejectRoute =
    result.route !== undefined &&
    ((rt.plan.conditionalOutgoing[result.route]?.length ?? 0) > 0 ||
      (rt.plan.conditionalOutgoing["*"]?.length ?? 0) > 0);
  if (
    result.error === undefined &&
    result.verdict === "REJECT" &&
    rt.plan.rejectOutgoing.length === 0 &&
    !hasConditionalForRejectRoute &&
    (rt.plan.primitive === "script" || (typeof result.exitCode === "number" && result.exitCode !== 0))
  ) {
    const hasNonZeroExit = typeof result.exitCode === "number" && result.exitCode !== 0;
    scriptFailureCode = hasNonZeroExit ? "SCRIPT_EXIT_NONZERO" : "SCRIPT_EXEC_FAILED";
    const rawDetail = (result.reason ?? "").trim() || (result.content ?? "").trim();
    const detail = rawDetail
      ? hasNonZeroExit && !rawDetail.includes(`exit code ${result.exitCode}`)
        ? `SCRIPT_EXIT_NONZERO (exit=${result.exitCode}): ${rawDetail}`
        : `${scriptFailureCode}: ${rawDetail}`
      : hasNonZeroExit
        ? `SCRIPT_EXIT_NONZERO (exit=${result.exitCode})`
        : "SCRIPT_EXEC_FAILED";
    result = {
      ...result,
      error: redactErrorSecrets(detail),
    };
  }

  // Step 8：留档 + 成本账单（deliveredByEdge 唯一真相）
  const status: SlotEntryRecord["status"] = result.error
    ? "failed"
    : result.verdict === "REJECT"
      ? "rejected"
      : "completed";
  const cost = result.cost;
  if (cost) {
    if (
      cost.estimated === true ||
      (cost.durationMs > 0 && cost.inputTokens + cost.outputTokens + cost.cacheReadTokens === 0)
    ) {
      host.emit("cost_usage_missing", uid, undefined, {
        model: cost.model,
        durationMs: cost.durationMs,
        estimated: Boolean(cost.estimated),
        inputTokens: cost.inputTokens,
        outputTokens: cost.outputTokens,
        estimatedUsd: cost.estimatedUsd,
      });
    }
    host.totalUsd += cost.estimatedUsd;
    host.totalTokens += cost.inputTokens + cost.outputTokens + cost.cacheReadTokens;
  }
  const record = await host.archive.recordEntry(host.graphId, host.branchId, {
    runId: host.runId,
    branchId: host.branchId,
    nodeUid: uid,
    timestamp: host.now(),
    status,
    inputsByEdge,
    blackboardReadVersions: blackboardVersions,
    ...(rt.lastRejectReason !== undefined ? { rejectReason: rt.lastRejectReason } : {}),
    ...(snapBefore !== undefined ? { workspaceSnapBefore: snapBefore } : {}),
    ...(snapAfter !== undefined ? { workspaceSnapAfter: snapAfter } : {}),
    inputHash,
    configHash: rt.plan.configHash,
    ...host.taskKeyField(uid),
    output: {
      // 留档保留节点自身输出；真正下发给下游的字符串见 deliveredByEdge。
      content: status === "failed" ? redactErrorSecrets(result.content) : result.content,
      ...(result.verdict !== undefined ? { verdict: result.verdict } : {}),
      ...(result.route !== undefined ? { route: result.route } : {}),
      ...(result.routes && result.routes.length > 0 ? { routes: result.routes } : {}),
      ...(result.routeScores && Object.keys(result.routeScores).length > 0 ? { routeScores: result.routeScores } : {}),
      ...(result.decisionConfidence !== undefined ? { decisionConfidence: result.decisionConfidence } : {}),
      ...(attentionScores && Object.keys(attentionScores).length > 0
        ? { attentionScores }
        : result.attentionScores && Object.keys(result.attentionScores).length > 0
          ? { attentionScores: result.attentionScores }
          : {}),
      ...(result.reason !== undefined ? { reason: redactErrorSecrets(result.reason) } : {}),
      ...(result.plan !== undefined ? { plan: result.plan } : {}),
      ...(result.spec !== undefined ? { spec: result.spec } : {}),
      ...(result.conditions !== undefined ? { conditions: result.conditions } : {}),
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(result.error !== undefined ? { error: redactErrorSecrets(result.error) } : {}),
      ...(result.attachments !== undefined ? { attachments: result.attachments } : {}),
      ...(result.bundleItems && result.bundleItems.length > 0
        ? { bundleItems: result.bundleItems }
        : {}),
      ...(result.uiArtifact !== undefined ? { uiArtifact: result.uiArtifact } : {}),
    },
    ...(result.uiArtifact !== undefined ? { uiArtifact: result.uiArtifact } : {}),
    artifactRefs,
    toolTraceIds: traceLines.map((trace) => trace.id),
    assurance,
    ...(cost !== undefined ? { cost } : {}),
    deliveredByEdge: delivery.byEdge,
  });

  rt.lastProducedOutput = delivery.primary;

  // 归档 entry 号按分支全局递增；本轮局部计数器必须以真实归档号为准，
  // 否则同一分支第二次运行时 state.json 会落后（entry 1 vs archive entry 2）。
  rt.entryCount = Math.max(rt.entryCount, record.entry);

  // Step 9：路由投递 + 预算熔断（节点或运行已失败/取消时不再挂起等待续费）
  await routeNode(host, rt, result, record.entry, delivery, sinkArtifactHandled, scriptFailureCode);
  if (
    (rt.status as NodeRT["status"]) !== "failed" &&
    host.getCurrentStatus() !== "failed" &&
    !host.cancelled
  ) {
    await host.checkBudget();
  }
}

// ── Step 1 复用（Pin / Bypass / Cache） ──────────────────

async function serveWithoutExecutor(
host: RuntimeV2Host,
  rt: NodeRT,
  result: NodeResultV2,
  opts: { statusOverride: SlotEntryRecord["status"]; skipRecord: boolean; entryLabel: string },
): Promise<void> {
  const uid = rt.plan.uid;
  const inputsByEdge = Object.fromEntries(rt.pending);
  const blackboardVersions: Record<string, number> = {};
  const inputHash = StalenessEngine.computeInputHash(
    Object.fromEntries(
      Object.entries(inputsByEdge).map(([edgeId, payload]) => [edgeId, payload.content]),
    ),
    blackboardVersions,
    aggregateAttachments(host, rt),
    { workspaceDir: host.archive.workspaceDir, graphId: host.graphId },
  );
  const delivery = computeDelivery(host, rt, result);
  let entry: number;
  if (opts.skipRecord) {
    entry = host.archive.getSlotMeta(host.graphId, host.branchId, uid).latestEntry ?? 0;
  } else {
    const record = await host.archive.recordEntry(host.graphId, host.branchId, {
      runId: host.runId,
      branchId: host.branchId,
      nodeUid: uid,
      timestamp: host.now(),
      status: opts.statusOverride,
      inputsByEdge,
      blackboardReadVersions: blackboardVersions,
      inputHash,
      configHash: rt.plan.configHash,
      ...host.taskKeyField(uid),
      output: {
        content: delivery.primary,
        ...(result.verdict !== undefined ? { verdict: result.verdict } : {}),
        ...(result.route !== undefined ? { route: result.route } : {}),
        ...(result.routes && result.routes.length > 0 ? { routes: result.routes } : {}),
        ...(result.routeScores && Object.keys(result.routeScores).length > 0 ? { routeScores: result.routeScores } : {}),
        ...(result.decisionConfidence !== undefined ? { decisionConfidence: result.decisionConfidence } : {}),
        ...(result.plan !== undefined ? { plan: result.plan } : {}),
        ...(result.spec !== undefined ? { spec: result.spec } : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
        ...(result.attachments !== undefined ? { attachments: result.attachments } : {}),
        ...(result.bundleItems && result.bundleItems.length > 0
          ? { bundleItems: result.bundleItems }
          : {}),
      },
      artifactRefs: [],
      toolTraceIds: [],
      assurance: "recorded",
      deliveredByEdge: delivery.byEdge,
    });
    entry = record.entry;
  }
  rt.entryCount = Math.max(rt.entryCount, entry);
  rt.lastProducedOutput = delivery.primary;
  await routeNode(host, rt, result, entry, delivery);
  await host.checkBudget();
}

async function reuseFromEntry(host: RuntimeV2Host, rt: NodeRT, latest: SlotEntryRecord): Promise<void> {
  const attachments = latest.output.attachments ?? [];
  const bundleItems = latest.output.bundleItems;
  const result: NodeResultV2 = {
    content: latest.output.content,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(bundleItems && bundleItems.length > 0 ? { bundleItems } : {}),
    ...(latest.output.verdict !== undefined ? { verdict: latest.output.verdict } : {}),
    ...(latest.output.route !== undefined ? { route: latest.output.route } : {}),
    ...(latest.output.plan !== undefined ? { plan: latest.output.plan } : {}),
    ...(latest.output.spec !== undefined ? { spec: latest.output.spec } : {}),
    ...(latest.output.reason !== undefined ? { reason: latest.output.reason } : {}),
    ...(latest.uiArtifact ?? latest.output.uiArtifact
      ? { uiArtifact: latest.uiArtifact ?? latest.output.uiArtifact }
      : {}),
  };
  rt.lastProducedOutput = latest.output.content;
  // 缓存复用：按留档中的真实投递载荷逐边投递。
  const byEdge: Record<string, { content: string; hash: string }> = {};
  for (const edgeId of rt.plan.outgoing) {
    const edge = host.plan.edges[edgeId];
    if (!edge || edge.kind === "reject" || edge.kind === "error") continue;
    const recorded = latest.deliveredByEdge?.[edgeId];
    const content = recorded?.content ?? computeDelivery(host, rt, result).byEdge[edgeId]?.content;
    if (content === undefined) continue;
    byEdge[edgeId] = { content, hash: recorded?.hash ?? sha256Hex(content) };
  }
  await routeNode(host, rt, result, latest.entry, {
    primary: latest.output.content,
    byEdge,
    attachments,
    ...(bundleItems && bundleItems.length > 0 ? { bundleItems } : {}),
  });
  // 受管运行（治理 runStep）的每次执行都必须有本 runId 的归档条目，否则对账会误判
  // “运行已结束但缺少完成记录”并阻塞步骤。缓存命中同样补一条零成本复用条目。
  if (host.deps.managedRun && !host.isManagedInput(rt.plan.uid)) {
    await host.archive.recordEntry(host.graphId, host.branchId, {
      runId: host.runId,
      branchId: host.branchId,
      nodeUid: rt.plan.uid,
      timestamp: host.now(),
      status: latest.status === "bypassed" ? "bypassed" : "completed",
      inputsByEdge: Object.fromEntries(rt.pending),
      blackboardReadVersions: latest.blackboardReadVersions,
      inputHash: latest.inputHash,
      configHash: latest.configHash,
      ...host.taskKeyField(rt.plan.uid),
      output: latest.output,
      artifactRefs: latest.artifactRefs,
      toolTraceIds: latest.toolTraceIds,
      assurance: latest.assurance,
      ...(latest.deliveredByEdge !== undefined ? { deliveredByEdge: latest.deliveredByEdge } : {}),
      cost: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        estimatedUsd: 0,
        durationMs: 1,
        model: "cache-hit",
      },
    });
  }
  rt.entryCount = Math.max(rt.entryCount, latest.entry);
  rt.status = "complete";
}

// ── Step 4 执行 + Retry ─────────────────────────────────

async function runExecutor(
host: RuntimeV2Host,
  rt: NodeRT,
  ctx: {
    input: string;
    entry: number;
    cwd: string;
    blackboard: Record<string, { value: unknown; version: number }>;
    hooks: NodeHooksV2;
    traces: ToolTraceRecord[];
    inputEditedByInterrupt?: boolean;
  },
): Promise<NodeResultV2> {
  const uid = rt.plan.uid;
  const paramOverrides = extractIncomingParamSocketOverrides(host, rt);
  const hasParamOverrides = Object.keys(paramOverrides).length > 0;
  const effectivePlan = hasParamOverrides
    ? {
        ...rt.plan,
        config: applyExposedParamsToConfig({
          ...rt.plan.config,
          paramValues: { ...(rt.plan.config.paramValues ?? {}), ...paramOverrides },
        }),
      }
    : rt.plan;
  const execRt: NodeRT = hasParamOverrides ? { ...rt, plan: effectivePlan } : rt;
  if (hasParamOverrides) {
    const stale = host.executors.get(uid);
    if (stale) {
      try {
        stale.dispose();
      } catch {
        /* 忽略 */
      }
      host.executors.delete(uid);
    }
  }
  let executor: NodeExecutorV2;
  try {
    executor = await host.getExecutor(execRt);
  } catch (err) {
    return {
      content: "",
      error: redactErrorSecrets(`executor_create_failed: ${err instanceof Error ? err.message : String(err)}`),
    };
  }
  if (rt.pendingExecutorRestore !== undefined && typeof executor.restoreStateSnapshot === "function") {
    try {
      executor.restoreStateSnapshot(rt.pendingExecutorRestore);
    } finally {
      rt.pendingExecutorRestore = undefined;
    }
  }

  const maxAttempts = Math.max(1, effectivePlan.config.retry.maxAttempts);
  const retryOn = effectivePlan.config.retry.retryOn;
  let result: NodeResultV2 = { content: "" };
  let attemptInput = ctx.input;
  let contractRepairUsed = false;

  for (let attempt = 1; ; attempt++) {
    if (host.cancelled || host.abort.signal.aborted) break;
    try {
      const taskMaterials = host.taskMaterialsFor(uid);
      const req: NodeRequestV2 = {
        node: effectivePlan,
        ...(taskMaterials ? {taskMaterials} : {}),
        input: attemptInput,
        entry: ctx.entry,
        ...(rt.lastRejectReason !== undefined ? { rejectReason: rt.lastRejectReason } : {}),
        blackboardSlice: ctx.blackboard,
        cwd: ctx.cwd,
        signal: host.abort.signal,
        hooks: ctx.hooks,
        ...(() => {
          const attachments = aggregateAttachments(host, rt);
          return attachments.length > 0 ? { attachments } : {};
        })(),
        ...(() => {
          const grants = rt.plan.config.mountGrants;
          return grants && grants.length > 0 ? { mountGrants: grants } : {};
        })(),
        ...(() => {
          const portInputs = aggregatePortInputs(host, rt);
          if (ctx.inputEditedByInterrupt) {
            const keys = Object.keys(portInputs);
            if (portInputs.in && portInputs.in.length > 0) {
              portInputs.in = [{ ...portInputs.in[0]!, content: attemptInput }];
            } else if (keys.length === 1) {
              const onlyKey = keys[0]!;
              portInputs[onlyKey] = [{ ...portInputs[onlyKey]![0]!, content: attemptInput }];
            } else {
              portInputs.in = [{ fromNodeUid: "__interrupt__", content: attemptInput }];
            }
          }
          return Object.keys(portInputs).length > 0 ? { portInputs } : {};
        })(),
        ...(() => {
          const bundleItems = aggregateBundleItems(host, rt);
          return bundleItems.length > 0 ? { bundleItems } : {};
        })(),
      };
      result = await executor.execute(req);
    } catch (err) {
      result = {
        content: "",
        error: redactErrorSecrets(err instanceof Error ? err.message : String(err)),
      };
    } finally {
      if (typeof executor.getStateSnapshot === "function") {
        try {
          const snap = executor.getStateSnapshot();
          if (snap !== undefined) rt.executorState = snap;
        } catch {
          /* 快照读取失败不掩盖主执行结果 */
        }
      }
    }
    if (typeof result.error === "string") {
      result = { ...result, error: redactErrorSecrets(result.error) };
    }
    if (!result.error) {
      // 契约校验放进重试循环：模型偶发用自然语言代替 submit_plan 时，
      // 先做一次定向修复重试，避免一次输出格式偏差就把整条产线判死。
      validateOutputContract(rt, result);
      if (!result.error) {
        // W21-5 / R4 P1-5：Judge 契约修复重跑（contractRepairUsed && attempt > 1）时，Attempt 1 已在同 (uid, entry) 留下有效 ok 轨迹，
        // 若 Attempt 2 仅补写逐字 criterion 而未重调工具导致 evidenceRef 为空，自动关联同回合已验证的 ok 轨迹；
        // 零工具回合 ctx.traces 中无 ok 轨迹，仍严格触发 R6c 拦截。
        const declared = rt.plan.config.outputContract.acceptance;
        if (
          rt.plan.primitive === "judge" &&
          result.verdict === "PASS" &&
          declared !== undefined &&
          declared.length > 0
        ) {
          if (contractRepairUsed && attempt > 1 && Array.isArray(result.conditions)) {
            const verdictToolName = rt.plan.config.outputContract.toolName ?? "judge_decision";
            const priorOkTraces = ctx.traces.filter(
              (t) => t.status === "ok" && t.toolName !== verdictToolName,
            );
            const latestPriorOk =
              priorOkTraces.length > 0 ? priorOkTraces[priorOkTraces.length - 1]!.traceId : undefined;
            if (latestPriorOk !== undefined) {
              result.conditions = result.conditions.map((c) =>
                c.met === true && c.evidenceRef === undefined
                  ? { ...c, evidenceRef: latestPriorOk }
                  : c,
              );
            }
          }
        }
        if (
          rt.plan.primitive === "judge" &&
          result.verdict === "PASS" &&
          declared !== undefined &&
          declared.length > 0 &&
          !contractRepairUsed
        ) {
          const traceLines = toTraceLines(host, uid, ctx.entry, ctx.traces, result.testCounts);
          const check = host.acceptance.verify(declared, result.conditions, traceLines, {
            now: host.now(),
            ...(rt.plan.config.outputContract.evidencePolicy !== undefined
              ? { evidencePolicy: rt.plan.config.outputContract.evidencePolicy }
              : {}),
          });
          if (
            !check.ok &&
            check.violations.length > 0 &&
            check.violations.every(
              (v) =>
                v.reason === "missing" ||
                v.reason === "rewritten" ||
                v.reason === "unverifiable",
            )
          ) {
            if (host.cancelled || host.abort.signal.aborted) break;
            contractRepairUsed = true;
            attemptInput = buildAcceptanceRepairInput(rt, ctx.input, declared, check.violations);
            host.emit("node_retry_scheduled", uid, undefined, {
              attempt,
              errKind: "schema_error",
              delayMs: 0,
              contractRepair: true,
              acceptanceRepair: true,
              violations: check.violations.map((v) => `${v.criterion}:${v.reason}`),
            });
            continue;
          }
        }
        return result;
      }
    }
    if (host.cancelled || host.abort.signal.aborted) break;
    const kind = classifyError(result.error);
    const contractError =
      result.error === "planner_missing_plan" ||
      result.error === "assistant_missing_spec" ||
      result.error === "judge_missing_verdict" ||
      result.error === "custom_schema_invalid_json" ||
      result.error.startsWith("custom_schema_validation_failed");
    // 结构化契约缺失始终给一次修复机会（即使 maxAttempts=1 / retryOn=[]），
    // 这是模型输出鲁棒性护栏，不是静默放行：修复后仍缺失则照常失败。
    const contractRepair = contractError && !contractRepairUsed;
    if (!contractRepair && (attempt >= maxAttempts || !retryOn.includes(kind))) break;
    if (contractRepair) {
      contractRepairUsed = true;
      attemptInput = buildContractRepairInput(rt, ctx.input, result.error);
      host.emit("node_retry_scheduled", uid, undefined, {
        attempt,
        errKind: "schema_error",
        delayMs: 0,
        contractRepair: true,
      });
      continue;
    }
    const delay = rt.plan.config.retry.backoffMs * Math.pow(2, attempt - 1);
    host.emit("node_retry_scheduled", uid, undefined, { attempt, errKind: kind, delayMs: delay });
    if (delay > 0) await sleep(delay, host.abort.signal);
    if (host.cancelled || host.abort.signal.aborted) break;
  }
  return result;
}
