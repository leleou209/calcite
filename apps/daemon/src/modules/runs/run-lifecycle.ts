/**
 * @calcite/daemon · U05 runs —— 运行启动、室节点沙箱试跑、终态收口、重启自愈（reconcileOnBoot）、续跑与 GC。
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PartialExecTarget } from "@calcite/archive";
import { AcceptanceVerifier, AssuranceEvaluator, ToolTraceLogger } from "@calcite/audit";
import {
  ResourceNotFoundError,
  assertSafeId,
  canonicalJson,
  classifyRunKind,
  parseWorkerTuning,
  redactErrorSecrets,
  resolveNodeClass,
  sha256Hex,
  type CostBudget,
  type Governance as G,
  type GraphTopologyDef,
  type RunFinalReason,
  type RunInvocation,
  type RunKind,
  type RunStatus,
  type RuntimeStateSnapshot,
  type ToolTraceRecord,
  type TriggerRunContext,
} from "@calcite/contract";
import {
  compileChamberForExecution,
  compileGraphV2,
  getChamberAtPath,
  isWiringNodeInstance,
  resolveChamberTestGraphId,
  authorityDigest,
} from "@calcite/graph";
import { RpcInvalidArgumentError } from "@calcite/rpc";
import { MessageFlowRuntimeV2, type RuntimeReportV2 } from "@calcite/runtime";
import { RunMetaStore, RunStore, writeFileAtomic, type RunMetaRecord } from "@calcite/store";
import { wrapExecutorsForChamber } from "./chamber-executor.ts";
import { cleanupPendingGatesForRun, makeSupervisor } from "./gate-coordinator.ts";
import {
  actionRunId,
  acquireManagedReadSlot,
  acquireManagedWriteLock,
  buildInitialWorktreeReceipt,
  checkManagedPlan,
  finalizeManagedWorktreeReceipt,
  lookupRun,
  managedExecTarget,
  registerManagedRunContext,
  resolveManagedRunBudget,
  resolveManagedWorktreePool,
  unregisterManagedRunContext,
  wrapExecutorsForWorktree,
  wrapVcsForWorktree,
  type ManagedGuard,
  type ManagedPlanAccess,
  type ManagedWorktreeLease,
  type ManagedWorktreePoolPort,
} from "./managed-run-bridge.ts";
import { deriveGoal, preflightModelsForPlan, runtimeLimitOptions } from "./preflight-validator.ts";
import {
  collectChamberOuterPortInputs,
  locateRunDir,
  reconcileOnBoot,
  resolveWorktreeUpstreams,
  systemGc,
  type StackedPoolExt,
} from "./run-lifecycle-helpers.ts";
import {
  RESUMABLE_RUN_STATUSES,
  RunNotResumableError,
  TERMINAL_RUN_STATUSES,
  UnprocessableEntityError,
  assertAuthorityStructure,
  requireString,
  type ActiveRun,
  type RunControllerHost,
  type RunSummaryItem,
} from "./run-types.ts";
import { buildRunSummary, updateRunIndex, upsertRunIndex, writeCost } from "./run-view-projector.ts";

export { locateRunDir, reconcileOnBoot, systemGc };

export async function startInternal(
  host: RunControllerHost,
  input: Record<string, unknown>,
  managed?: { req: G.ManagedRun; guard: ManagedGuard; worktreePool?: ManagedWorktreePoolPort },
) {
  const graphId = requireString(input.graphId, "graphId");
  const branchId = typeof input.branchId === "string" ? input.branchId : "main";
  const managedId = managed && actionRunId(managed.req, managed.req.actionId);
  if (managed && managedId) {
    const prior = lookupRun(host.runDir(graphId,managedId),managed.req,managed.req.actionId,host.activeRuns.has(managedId),managed.req);
    if (prior.state === "running" || prior.state === "ended") return { runId: managedId };
    if (prior.state === "registered" && !host.activeRuns.has(managedId)) {
      // 只登记了 started=false、从未真正启动的半成品（启动中途异常/崩溃）：清理后重试。
      try {
        rmSync(host.runDir(graphId,managedId), { recursive: true, force: true });
      } catch {
        throw new Error("原运行登记未完成且无法清理，请核对工作留档");
      }
    } else if (prior.state !== "not_started") {
      throw new Error("原运行需核对，请勿重复启动");
    }
  }
  const rootTopology = host.d.packageStore.loadTopology(graphId);
  if (rootTopology === undefined) throw new ResourceNotFoundError("graph", graphId);
  assertAuthorityStructure(rootTopology, host.d.prefabs);

  if (Array.isArray(input.chamberPath) && input.chamberPath.length > 0) {
    return host.startChamberTest(graphId, branchId, rootTopology, input);
  }

  const topology = rootTopology;
  const branches = host.d.archive.listBranches(graphId);
  if (!branches.branches.some((b) => b.id === branchId)) {
    throw new ResourceNotFoundError("branch", branchId);
  }
  const allActiveNodes = Object.values(topology.nodes).filter((n) => n.lifecycle === "active");
  if (allActiveNodes.length === 0) {
    throw new UnprocessableEntityError("当前画布还没有任何节点，请先添加步骤节点后再运行。");
  }
  const activeNodes = allActiveNodes.filter((n) => !isWiringNodeInstance(n, host.d.prefabs));
  if (activeNodes.length === 0) {
    throw new UnprocessableEntityError("当前画布仅有布线元件，请先添加可执行步骤节点后再运行。");
  }
  // Keep the signed graph intact. Preflight, execution and resume all see the same private snapshot.
  let runTopology = topology;
  let temporaryBase: { uid: string; configHash: string } | undefined;
  if (managed?.req.temporary !== undefined) {
    const uid = managed.req.target.nodeUid;
    const node = topology.nodes[uid];
    if (!node || node.lifecycle !== "active" || node.primitive !== "worker" ||
        resolveNodeClass(node.primitive, host.d.prefabs.resolveInstance(node)) !== "agent") {
      throw new Error(`节点 ${uid} 不是可调参的工作节点`);
    }
    const tuning = parseWorkerTuning(managed.req.temporary);
    temporaryBase = { uid, configHash: compileGraphV2(topology, host.d.prefabs).nodes[uid]!.configHash };
    runTopology = { ...topology, nodes: { ...topology.nodes,
      [uid]: { ...node, overrides: { ...node.overrides, ...tuning } } } };
  }
  const plan = compileGraphV2(runTopology, host.d.prefabs);
  const rawTarget = (input.target as PartialExecTarget | undefined) ?? { mode: "full" as const };
  const target = managed ? managedExecTarget(rawTarget) : rawTarget;

  // W3-2 / U0-1：启动前按 target 实际执行范围模型预检（跳过无关/非活跃/非 LLM 节点）。
  preflightModelsForPlan(host, plan, target, graphId, branchId);

  // W21-7：在获取写锁前完成 goal 校验与推导，杜绝异常泄漏写锁。
  // 受管运行在加锁前完成权限/能力判定：只读运行走共享读锁，授权可写运行必须拿独占写锁。
  const managedGrant = managed ? managed.guard(managed.req) : undefined;
  const managedBudget = managed ? resolveManagedRunBudget(process.env) : undefined;
  const managedAccess: ManagedPlanAccess | undefined = managed && managedGrant
    ? checkManagedPlan(plan, managed.req, managedGrant, host.d.prefabs)
    : undefined;
  const goal = deriveGoal(host, managedGrant ? managedGrant.goal : input.goal, plan, graphId);

  // 热重探测 VCS（copy_fallback → git）后再取写锁。
  await host.refreshVcs();

  const lockKey = `${graphId}:${branchId}`;
  // 受管只读运行按 parallelism 并发；可写受管运行在合格 Git 仓库且启用池时分配隔离 worktree 并行放行，
  // 非 Git 或未启用池时退回独占主工作区串行写锁；普通运行仍是独占写锁。
  const worktreePool: StackedPoolExt | undefined = managed ? resolveManagedWorktreePool(host, managed.req, managedGrant, managed.worktreePool) : undefined;
  let worktreeLease: ManagedWorktreeLease | undefined;
  let ephemeralReadonlyWorktree = false;
  let releaseReadSlot: (() => void) | undefined;
  let releaseLock: () => void;
  if (managed && worktreePool && managedId && worktreePool.isEligible(host.d.workspaceDir)) {
    const upstreams = resolveWorktreeUpstreams(host, worktreePool, managed.req, managedGrant);
    if (managedAccess === "write" || (managedAccess === "read" && (upstreams.upstreamRunIds?.length ?? 0) > 0)) {
      worktreeLease = (await worktreePool.allocate({ runId: managedId, orderId: managed.req.orderId, stepId: managed.req.stepId, attempt: managed.req.attempt, ...upstreams })) ?? undefined;
      ephemeralReadonlyWorktree = managedAccess === "read" && Boolean(worktreeLease);
    }
  }
  try {
    if (managed && managedAccess === "write") {
      releaseLock = await acquireManagedWriteLock(host, lockKey, worktreeLease ? { usesWorktree: true } : undefined);
    } else {
      if (managed && managedGrant && managedBudget && managedAccess === "read") {
        releaseReadSlot = await acquireManagedReadSlot(host, lockKey, managedGrant.maxParallel ?? managedBudget.maxParallel);
      }
      releaseLock = await host.d.lock.acquire(lockKey, { mode: managed ? "read" : "write" });
    }
  } catch (err) {
    releaseReadSlot?.();
    if (worktreePool && worktreeLease) void worktreePool.discard(worktreeLease.runId).catch(() => undefined);
    throw err;
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseLock();
    releaseReadSlot?.();
  };

  let runId = "";
  let managedDirToClean: string | undefined;
  let managedStarted = false;
  try {
    // 注：局部重做回滚由 runtime-v2 单一真相处理（rollbackSnapRef），此处不再重复 restoreSnapshot。
    if (managed && managedId) {
      const { req } = managed;
      // 取得写锁/读锁后必须重新核对当前订单及祖先授权/硬截止/修订，
      // 避免排队等待锁期间任务已到期或被暂停却仍启动写入。
      const grant = managed.guard(req);
      const latest = host.d.packageStore.getRevisionInfo(graphId);
      if (!latest || latest.version !== req.expected.version || latest.minorSeq !== req.expected.minorSeq ||
          latest.hash !== req.expected.hash || sha256Hex(JSON.stringify(topology)) !== latest.hash ||
          authorityDigest(topology,host.d.prefabs) !== req.expected.authorityHash) {
        throw new Error("受管任务使用的图或权限已变化，请刷新后重新预演");
      }
      const lockedAccess = checkManagedPlan(plan,req,grant,host.d.prefabs);
      if (managedAccess !== undefined && lockedAccess !== managedAccess) {
        throw new Error("受管运行权限判定在加锁期间发生变化，请重新预演");
      }
      // 默认路径（无成本额度）不注入价格上限；工具调用与墙钟硬上限默认关闭，仅在显式配置环境变量时启用。
      if (grant.maxUsd !== undefined) input.budget = { maxUsd: grant.maxUsd };
      if (existsSync(host.runDir(graphId,managedId))) throw new Error("执行动作已经登记，请核对原运行");
    }
    runId = managedId ?? host.nextRunId();
    const dir = host.runDir(graphId, runId);
    if (managed) {
      mkdirSync(join(dir, ".."), {recursive:true});
      mkdirSync(dir);
      managedDirToClean = dir;
    } else mkdirSync(dir, { recursive: true });

    const runStore = new RunStore(dir, runId);
    const metaStore = new RunMetaStore(dir);
    const tools = new ToolTraceLogger(dir, { runId });
    writeFileAtomic(join(dir, "graph.snap.json"), JSON.stringify(runTopology, null, 2));
    // The receipt still identifies the authorized graph. Hash the private run snapshot separately.
    const effectiveHash = temporaryBase && sha256Hex(JSON.stringify(runTopology));
    const initialWorktree = worktreeLease && !ephemeralReadonlyWorktree ? buildInitialWorktreeReceipt(worktreeLease) : undefined;
    const markManaged = (started: boolean) => {
      if (managed) writeFileAtomic(join(dir,"managed.json"), JSON.stringify({
        runId, actionId: managed.req.actionId, snapshotHash: managed.req.expected.hash,
        requestHash: sha256Hex(canonicalJson(managed.req)), started,
        access: managedAccess ?? "read",
        temporaryBase, effectiveHash, taskMaterials: managedGrant?.taskMaterials,
        ...(initialWorktree ? { worktree: initialWorktree } : {}),
      }));
    };
    markManaged(false);
    if (managed && managedBudget) {
      // 硬执行预算与原因随 run 目录归档；提示词预算只是软约束，这里才是执行层真相。
      writeFileAtomic(join(dir, "budget.json"), JSON.stringify({
        schemaVersion: 1,
        runId,
        kind: "managed-run-budget",
        limits: {
          maxToolCalls: managedBudget.maxToolCalls,
          maxWallClockMs: managedBudget.maxWallClockMs,
          wrapUpMs: managedBudget.wrapUpMs,
          maxParallel: managedGrant?.maxParallel ?? managedBudget.maxParallel,
        },
        startedAt: host.now(),
      }, null, 2));
    }

    const explicitRunKind: RunKind | undefined =
      input.runKind === "production" || input.runKind === "trial" || input.runKind === "chamber_test"
        ? input.runKind
        : undefined;
    const runKind = classifyRunKind({
      ...(explicitRunKind !== undefined ? { runKind: explicitRunKind } : {}),
      target,
      graphId,
      runId,
    });

    const meta: RunMetaRecord = {
      schemaVersion: 2,
      runId,
      graphId,
      graphVersion: topology.version,
      branchId,
      goal,
      status: "running",
      budget: input.budget as CostBudget | undefined,
      target,
      createdAt: host.now(),
      runKind,
      ...(input.graphSnapshotRef !== undefined ? { graphSnapshotRef: String(input.graphSnapshotRef) } : {}),
    };
    metaStore.writeMeta(meta);

    upsertRunIndex(host, graphId, buildRunSummary(host, meta, 0));
    const supervisor = makeSupervisor(host, runId, graphId, branchId);

    const baseExecutors = wrapExecutorsForChamber(host, host.d.executorFactory, 0);
    const runtime = new MessageFlowRuntimeV2({
      topology: runTopology,
      temporaryBase,
      prefabs: host.d.prefabs,
      archive: host.d.archive,
      executors: worktreeLease ? wrapExecutorsForWorktree(baseExecutors, worktreeLease.worktreePath) : baseExecutors,
      ...(host.d.attentionEvaluator ? { attentionEvaluator: host.d.attentionEvaluator } : {}),
      vcs: worktreeLease ? wrapVcsForWorktree(host.d.vcs, host.d.workspaceDir, worktreeLease.worktreePath) : host.d.vcs,
      artifacts: host.d.artifacts,
      supervisor,
      acceptance: new AcceptanceVerifier(),
      assurance: new AssuranceEvaluator(),
      onEvent: (ev) => host.handleRuntimeEvent(runId, runStore, metaStore, ev),
      onToolTrace: (trace) => host.appendToolTrace(tools, runId, trace),
      onCheckpoint: (state: RuntimeStateSnapshot) => {
        // O(1) 取 seq，不再每次 checkpoint 全量重读 events.jsonl。
        runStore.checkpoint(state, runStore.lastSeq());
      },
      now: host.now,
      runId,
      // M1-5：受管工作运行必须把「订单目标 + 步骤 expected」注入执行输入；
      // 无上游输入时 worker 也能收到任务，而不是空 user message。
      ...(managed ? { managedRun: true, taskMaterials: managedGrant?.taskMaterials } : {}),
      ...host.runtimeExportOptions(),
      ...runtimeLimitOptions(managedBudget),
    });

    const triggerContext =
      input.triggerContext && typeof input.triggerContext === "object"
        ? (input.triggerContext as TriggerRunContext)
        : undefined;
    const threadId =
      typeof input.threadId === "string" && input.threadId.trim()
        ? input.threadId.trim()
        : triggerContext?.threadId?.trim() || undefined;
    const forkFromCheckpointId =
      typeof input.forkFromCheckpointId === "string" && input.forkFromCheckpointId.trim()
        ? input.forkFromCheckpointId.trim()
        : undefined;
    const statePatch =
      input.statePatch && typeof input.statePatch === "object" && !Array.isArray(input.statePatch)
        ? (input.statePatch as Record<string, unknown>)
        : undefined;
    const invocation: RunInvocation = {
      graphId,
      branchId,
      target,
      goal,
      budget: meta.budget,
      ...(triggerContext ? { triggerContext } : {}),
      ...(input.oneshotOnly === true ? { oneshotOnly: true } : {}),
      ...(threadId ? { threadId } : {}),
      ...(forkFromCheckpointId ? { forkFromCheckpointId } : {}),
      ...(statePatch ? { statePatch } : {}),
    };
    const entry: ActiveRun = {
      runId,
      graphId,
      branchId,
      dir,
      runtime,
      runStore,
      metaStore,
      tools,
      release,
      status: "running",
      promise: null,
      managed: Boolean(managed),
    };
    host.activeRuns.set(runId, entry);

    markManaged(true);
    managedStarted = true;
    if (managed) {
      registerManagedRunContext(runId, {
        graphId,
        orderId: managed.req.orderId,
        stepId: managed.req.stepId,
      });
    }
    const finishWorktree = () =>
      worktreePool && worktreeLease
        ? (ephemeralReadonlyWorktree ? worktreePool.discard(worktreeLease.runId).catch(() => undefined) : finalizeManagedWorktreeReceipt(worktreePool, worktreeLease, dir))
        : Promise.resolve();
    entry.promise = runtime
      .run(invocation)
      .then(async (report) => {
        await finishWorktree();
        await finalizeRun(host, entry, report);
        return report;
      })
      .catch(async (err) => {
        await finishWorktree();
        // W21-7：markRunFailed 已完成落盘与广播，严禁在后台 Promise 再次抛错触发 unhandledRejection。
        await markRunFailed(host, entry, err);
      })
      .finally(() => {
        if (managed) unregisterManagedRunContext(runId);
        entry.release();
        host.activeRuns.delete(runId);
        flushTerminalLifecycle(host, entry);
        if (managed) {
          try {
            host.d.onManagedRunEnd?.({ rootGraphId: graphId, branchId });
          } catch (err) {
            console.warn("[run-lifecycle] onManagedRunEnd wakeup failed:", err);
          }
        }
      });

    return {
      runId,
      ...(worktreeLease && !ephemeralReadonlyWorktree ? { worktreeRunId: worktreeLease.runId, worktreePath: worktreeLease.worktreePath } : {}),
    };
  } catch (err) {
    if (runId) host.activeRuns.delete(runId);
    if (managed && !managedStarted && worktreePool && worktreeLease) {
      void worktreePool.discard(worktreeLease.runId).catch(() => undefined);
    }
    // 受管运行尚未真正启动就失败时清理半成品目录，否则下一次对账会看到
    // registered/managed.json 而无法重新启动，也无法在有限重试后落失败回执。
    if (managed && !managedStarted && managedDirToClean) {
      try {
        rmSync(managedDirToClean, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.debug("[run-lifecycle] cleanup partial managed run dir failed:", cleanupErr);
      }
    }
    release();
    throw err;
  }
}

/** 室节点独立沙箱试跑（run.start 传入 chamberPath + 可选 chamberInputs）。 */
export async function startChamberTest(host: RunControllerHost, 
  rootGraphId: string,
  requestedBranchId: string,
  rootTopology: GraphTopologyDef,
  input: Record<string, unknown>,
): Promise<{ runId: string; chamberGraphId: string; outputPinSinkUids: Record<string, string> }> {
  const rawPath = input.chamberPath as unknown[];
  const chamberPath: string[] = [];
  for (const seg of rawPath) {
    if (typeof seg !== "string" || seg.trim().length === 0) {
      throw new RpcInvalidArgumentError("chamberPath 必须是非空字符串数组");
    }
    const clean = seg.trim();
    assertSafeId(clean, "chamberPath");
    chamberPath.push(clean);
  }

  const chamberTarget = getChamberAtPath(rootTopology, chamberPath);
  if (!chamberTarget) {
    throw new ResourceNotFoundError("chamber", chamberPath.join("/"));
  }

  const chamberUid = chamberPath[chamberPath.length - 1]!;
  const defaultInPinId = chamberTarget.node.overrides.ports?.inputs?.[0]?.id ?? "in";

  // 1) 自动从外层图（或父室）最新留档拉取已接线的输入总线引脚数据，并合并显式 chamberInputs
  const outerPortInputs = collectChamberOuterPortInputs(host, {
    rootGraphId,
    requestedBranchId,
    rootTopology,
    chamberPath,
    chamberUid,
    defaultInPinId,
    rawChamberInputs: input.chamberInputs,
  });

  // 3) 计算派生图 ID 与有效分支（若该室测试图尚无目标分支则回退 activeBranchId / "main"）
  const chamberGraphId = resolveChamberTestGraphId(rootGraphId, chamberPath);
  assertSafeId(chamberGraphId, "chamberGraphId");
  const chamberBranches = host.d.archive.listBranches(chamberGraphId);
  const effectiveBranchId = chamberBranches.branches.some((b) => b.id === requestedBranchId)
    ? requestedBranchId
    : chamberBranches.activeBranchId || "main";

  // 4) 编译室节点（允许无输出总排连线时自动补挂虚拟测试汇 __chamber_test_sink__）
  const compiled = compileChamberForExecution({
    chamberUid,
    inlineGraph: chamberTarget.graph,
    outerPortInputs,
    compiledGraphId: chamberGraphId,
    allowNoSink: true,
  });
  const compiledTopology = compiled.topology;
  const plan = compileGraphV2(compiledTopology, host.d.prefabs);
  const target = (input.target as PartialExecTarget | undefined) ?? { mode: "full" as const };

  if (target.mode === "run_single_node" && !plan.nodes[target.nodeUid]) {
    throw new ResourceNotFoundError("node", target.nodeUid);
  }

  // 5) 仅对室内部（按 target 实际待执行范围）的活跃 LLM 节点执行模型预检
  preflightModelsForPlan(host, plan, target, chamberGraphId, effectiveBranchId);

  const goal = deriveGoal(host, input.goal, plan, rootGraphId);
  await host.refreshVcs();

  const releaseLock = await host.d.lock.acquire(`${chamberGraphId}:${effectiveBranchId}`);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseLock();
  };

  let runId = "";
  try {
    runId = host.nextRunId();
    const dir = host.runDir(chamberGraphId, runId);
    mkdirSync(dir, { recursive: true });

    const runStore = new RunStore(dir, runId);
    const metaStore = new RunMetaStore(dir);
    const tools = new ToolTraceLogger(dir, { runId });
    writeFileAtomic(join(dir, "graph.snap.json"), JSON.stringify(compiledTopology, null, 2));

    const meta: RunMetaRecord = {
      schemaVersion: 2,
      runId,
      graphId: chamberGraphId,
      graphVersion: compiledTopology.version,
      branchId: effectiveBranchId,
      goal,
      status: "running",
      budget: input.budget as CostBudget | undefined,
      target,
      createdAt: host.now(),
      chamberPath: [...chamberPath],
      chamberGraphId,
      chamberTest: true,
      runKind: "chamber_test",
      rootGraphId,
      ...(input.graphSnapshotRef !== undefined ? { graphSnapshotRef: String(input.graphSnapshotRef) } : {}),
    };
    metaStore.writeMeta(meta);

    upsertRunIndex(host, chamberGraphId, buildRunSummary(host, meta, 0));

    const supervisor = makeSupervisor(host, runId, chamberGraphId, effectiveBranchId);
    const runtime = new MessageFlowRuntimeV2({
      topology: compiledTopology,
      prefabs: host.d.prefabs,
      archive: host.d.archive,
      executors: wrapExecutorsForChamber(host, host.d.executorFactory, 0),
      ...(host.d.attentionEvaluator ? { attentionEvaluator: host.d.attentionEvaluator } : {}),
      vcs: host.d.vcs,
      artifacts: host.d.artifacts,
      supervisor,
      acceptance: new AcceptanceVerifier(),
      assurance: new AssuranceEvaluator(),
      onEvent: (ev) => host.handleRuntimeEvent(runId, runStore, metaStore, ev),
      onToolTrace: (trace) => host.appendToolTrace(tools, runId, trace),
      onCheckpoint: (state: RuntimeStateSnapshot) => {
        runStore.checkpoint(state, runStore.lastSeq());
      },
      now: host.now,
      runId,
      ...host.runtimeExportOptions(rootGraphId),
      ...runtimeLimitOptions(),
    });

    const invocation: RunInvocation = {
      graphId: chamberGraphId,
      branchId: effectiveBranchId,
      target,
      goal,
      budget: meta.budget,
      chamberPath: [...chamberPath],
      chamberGraphId,
      chamberTest: true,
    };
    const entry: ActiveRun = {
      runId,
      graphId: chamberGraphId,
      branchId: effectiveBranchId,
      dir,
      runtime,
      runStore,
      metaStore,
      tools,
      release,
      status: "running",
      promise: null,
    };
    host.activeRuns.set(runId, entry);

    entry.promise = runtime
      .run(invocation)
      .then(async (report) => {
        await finalizeRun(host, entry, report);
        return report;
      })
      .catch(async (err) => {
        await markRunFailed(host, entry, err);
      })
      .finally(() => {
        entry.release();
        host.activeRuns.delete(runId);
      });

    return { runId, chamberGraphId, outputPinSinkUids: compiled.outputPinSinkUids };
  } catch (err) {
    if (runId) host.activeRuns.delete(runId);
    release();
    throw err;
  }
}


export function forwardToolTraceToParents(host: RunControllerHost, 
  parentRunId: string,
  subRunId: string,
  parentNodeUid: string,
  trace: ToolTraceRecord,
): void {
  const visited = new Set<string>([subRunId]);
  let curParentId: string | undefined = parentRunId;
  let curParentNodeUid = parentNodeUid;
  while (curParentId && !visited.has(curParentId)) {
    visited.add(curParentId);
    const active = host.activeRuns.get(curParentId);
    if (active) {
      try {
        host.appendToolTrace(active.tools, curParentId, trace, {
          subRunId,
          parentNodeUid: curParentNodeUid,
        });
      } catch (err) {
        console.debug("[run-lifecycle] forwardToolTraceToParents failed:", err);
      }
    }
    const parentSummary: RunSummaryItem | undefined = host.runIndex.get(curParentId)?.summary;
    const grandParent: { runId: string; nodeUid: string } | undefined = parentSummary?.parentRun;
    if (!grandParent) break;
    curParentId = grandParent.runId;
    curParentNodeUid = grandParent.nodeUid;
  }
}

/** W21-3：运行取消/终态时清理内存挂起 waiter 并将磁盘 pending 闸门标为 expired。 */

export async function finalizeRun(host: RunControllerHost, entry: ActiveRun, report: RuntimeReportV2): Promise<void> {
  cleanupPendingGatesForRun(host, entry.runId);
  // 硬执行预算命中：把原因/用量/处置合并进 run 目录的 budget.json（run_ended 事件同样携带）。
  if (report.budgetExhausted) {
    try {
      const budgetFile = join(entry.dir, "budget.json");
      const prior = existsSync(budgetFile)
        ? JSON.parse(readFileSync(budgetFile, "utf8")) as Record<string, unknown>
        : {};
      writeFileAtomic(budgetFile, JSON.stringify({
        ...prior,
        runId: entry.runId,
        exhausted: report.budgetExhausted,
        endedAt: host.now(),
      }, null, 2));
    } catch (err) {
      console.warn("[run-lifecycle] write exhausted budget.json failed:", err);
    }
  }
  const reportStatus = report.status as RunStatus;
  const finalStatus: RunStatus =
    entry.status === "cancelled" || reportStatus === "cancelled" ? "cancelled" : reportStatus;
  entry.status = finalStatus;
  const finalReason: RunFinalReason =
    finalStatus === "cancelled"
      ? "cancelled"
      : report.finalReason ??
        (finalStatus === "completed"
          ? "ok"
          : finalStatus === "failed"
            ? "node_failed"
            : "blocked_no_ready");
  let endedAt: number | undefined;
  try {
    endedAt = entry.metaStore.updateStatus(finalStatus, undefined, { finalReason }).endedAt;
  } catch (err) {
    console.warn("[run-lifecycle] updateStatus on finalizeRun failed:", err);
  }
  try {
    await writeCost(host, entry);
  } catch (err) {
    console.warn("[run-lifecycle] writeCost on finalizeRun failed:", err);
  }
  let costUsd = 0;
  try {
    costUsd = entry.metaStore.readCost()?.totalUsd ?? 0;
  } catch (err) {
    console.debug("[run-lifecycle] readCost on finalizeRun failed:", err);
  }
  updateRunIndex(host, entry.runId, {
    status: finalStatus,
    costUsd,
    updatedAt: host.now(),
    endedAt: endedAt ?? host.now(),
  });
  const failedSummary =
    finalStatus === "failed" || finalStatus === "blocked"
      ? finalReason
      : undefined;
  entry.terminalNotice = {
    status: finalStatus,
    ...(failedSummary ? { error: redactErrorSecrets(String(failedSummary)) } : {}),
  };
}

/** W20-2：运行时异常/崩溃路径也必须留终态事件与 run.json，且只写一次 endedAt。 */
async function markRunFailed(host: RunControllerHost, entry: ActiveRun, err: unknown): Promise<void> {
  cleanupPendingGatesForRun(host, entry.runId);
  entry.status = "failed";
  const rawReason = err instanceof Error ? err.message : String(err);
  const reason = redactErrorSecrets(rawReason);
  emitTerminalEvent(host, entry, "failed", "node_failed", { reason, error: reason });
  let endedAt: number | undefined;
  try {
    endedAt = entry.metaStore.updateStatus("failed", undefined, { finalReason: "node_failed" }).endedAt;
  } catch (metaErr) {
    console.warn("[run-lifecycle] updateStatus on markRunFailed failed:", metaErr);
  }
  try {
    await writeCost(host, entry);
  } catch (costErr) {
    console.warn("[run-lifecycle] writeCost on markRunFailed failed:", costErr);
  }
  updateRunIndex(host, entry.runId, {
    status: "failed",
    updatedAt: host.now(),
    endedAt: endedAt ?? host.now(),
  });
  entry.terminalNotice = {
    status: "failed",
    error: reason,
  };
}

function flushTerminalLifecycle(host: RunControllerHost, entry: ActiveRun): void {
  const notice = entry.terminalNotice;
  if (!notice) return;
  entry.terminalNotice = undefined;
  host.notifyRunLifecycle({
    runId: entry.runId,
    graphId: entry.graphId,
    status: notice.status,
    ...(notice.error ? { error: notice.error } : {}),
  });
}

function emitTerminalEvent(host: RunControllerHost, 
  entry: ActiveRun,
  status: RunStatus,
  finalReason: RunFinalReason,
  extra: Record<string, unknown> = {},
): void {
  try {
    const existing = entry.runStore.list();
    let lastStartIdx = -1;
    for (let i = existing.length - 1; i >= 0; i--) {
      if (existing[i]!.type === "run_resumed" || existing[i]!.type === "run_started") {
        lastStartIdx = i;
        break;
      }
    }
    const tailEnded = existing.slice(lastStartIdx + 1).filter((event) => event.type === "run_ended");
    const lastEnded = tailEnded.length > 0 ? tailEnded[tailEnded.length - 1] : undefined;
    if (lastEnded && lastEnded.data?.status === status) return;
    if (lastEnded && lastEnded.data?.status !== "interrupted") return;
    host.emitRunEvent(entry.runStore, entry.runId, {
      seq: 0,
      type: "run_ended",
      timestamp: host.now(),
      data: { status, finalReason, runId: entry.runId, ...extra },
    });
  } catch (err) {
    console.warn("[run-lifecycle] emitTerminalEvent failed:", err);
  }
}

/** W4-3 / W21-2 / W21-7：透明重建磁盘上的运行并续跑（终态 409 守卫 + 预算持久化 + 工具留痕）。 */
export async function resumeRun(host: RunControllerHost, runId: string, grantExtraBudgetUsd?: number): Promise<{ resumed: true }> {
  if (
    grantExtraBudgetUsd !== undefined &&
    (typeof grantExtraBudgetUsd !== "number" ||
      !Number.isFinite(grantExtraBudgetUsd) ||
      grantExtraBudgetUsd < 0)
  ) {
    throw new RpcInvalidArgumentError("grantExtraBudgetUsd 必须是非负有限数");
  }
  const active = host.activeRuns.get(runId);
  if (active) {
    if (TERMINAL_RUN_STATUSES.has(active.status)) {
      throw new RunNotResumableError(runId, active.status);
    }
    active.runtime.resumeFromWait(grantExtraBudgetUsd !== undefined ? { grantExtraBudgetUsd } : {});
    active.status = "running";
    active.metaStore.updateStatus("running", undefined, { clearEndedAt: true });
    updateRunIndex(host, runId, { status: "running", updatedAt: host.now(), endedAt: null });
    return { resumed: true };
  }
  const dir = locateRunDir(host, runId);
  const metaStore = new RunMetaStore(dir);
  const meta = metaStore.readMeta();
  if (!meta) throw new ResourceNotFoundError("run", runId);
  // W21-2：仅允许 paused / waiting / interrupted 续跑；终态一律 409 拒绝且不改动磁盘。
  if (!RESUMABLE_RUN_STATUSES.has(meta.status)) {
    throw new RunNotResumableError(runId, meta.status);
  }
  const snapFile = join(dir, "graph.snap.json");
  if (!existsSync(snapFile)) throw new Error(`运行缺少 graph.snap.json：${runId}`);
  const topology = JSON.parse(readFileSync(snapFile, "utf8")) as GraphTopologyDef;

  // W20-3：重建路径必须重新取得单写者锁，避免与并行恢复/运行撞车。
  // 受管恢复与新建一致：只读走共享读锁，授权可写走独占写锁；普通运行仍独占写锁。
  const managedResume = existsSync(join(dir, "managed.json"));
  const registration = managedResume ? JSON.parse(readFileSync(join(dir, "managed.json"), "utf8")) : undefined;
  if (registration?.temporaryBase && (registration.effectiveHash !== sha256Hex(JSON.stringify(topology)) ||
      !meta.target || !("nodeUid" in meta.target) || meta.target.nodeUid !== registration.temporaryBase.uid)) {
    throw new Error("受管运行的临时配置与快照不匹配，请核对运行记录后重新派单");
  }
  if (registration?.taskMaterials !== undefined && (!Array.isArray(registration.taskMaterials) ||
      registration.taskMaterials.some((m:G.TaskMaterial) => typeof m?.content !== "string" || sha256Hex(m.content) !== m.digest))) {
    throw new Error("任务引用快照损坏，请核对资料后重新启动步骤");
  }
  const managedResumeBudget = managedResume ? resolveManagedRunBudget(process.env) : undefined;
  // 受管恢复沿用启动时持久化的访问模式：可写运行必须重新拿独占写锁（同分支排队）。
  // 旧记录没有 access 字段时按只读处理，保持向后兼容与 fail-safe。
  const managedResumeWritable = managedResume && registration?.access === "write";
  const releaseLock = managedResume
    ? (managedResumeWritable
        ? await acquireManagedWriteLock(host, `${meta.graphId}:${meta.branchId}`)
        : await host.d.lock.acquire(`${meta.graphId}:${meta.branchId}`, { mode: "read" }))
    : await host.d.lock.acquire(`${meta.graphId}:${meta.branchId}`);
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseLock();
  };

  try {
    // W21-2：磁盘恢复追加预算持久化（有显式 meta.budget.maxUsd 则累加落盘；否则透传给 runtime.extraBudgetUsd 并立刻写检查点，避免双倍累加）。
    const extraGrant = grantExtraBudgetUsd !== undefined && grantExtraBudgetUsd > 0 ? grantExtraBudgetUsd : 0;
    let effectiveBudget = meta.budget;
    let invocationExtraGrant: number | undefined;
    if (extraGrant > 0) {
      if (meta.budget?.maxUsd !== undefined) {
        effectiveBudget = { ...meta.budget, maxUsd: meta.budget.maxUsd + extraGrant };
        metaStore.writeMeta({ ...meta, budget: effectiveBudget });
      } else {
        invocationExtraGrant = extraGrant;
      }
    }

    const stateFile = join(dir, "state.json");
    const runStore = new RunStore(dir, runId);
    const tools = new ToolTraceLogger(dir, { runId });
    const supervisor = makeSupervisor(host, runId, meta.graphId, meta.branchId);
    const runtime = new MessageFlowRuntimeV2({
      topology,
      prefabs: host.d.prefabs,
      archive: host.d.archive,
      executors: wrapExecutorsForChamber(host, host.d.executorFactory, 0),
      ...(host.d.attentionEvaluator ? { attentionEvaluator: host.d.attentionEvaluator } : {}),
      vcs: host.d.vcs,
      artifacts: host.d.artifacts,
      supervisor,
      acceptance: new AcceptanceVerifier(),
      assurance: new AssuranceEvaluator(),
      onEvent: (ev) => host.handleRuntimeEvent(runId, runStore, metaStore, ev),
      onToolTrace: (trace) => host.appendToolTrace(tools, runId, trace),
      onCheckpoint: (state) => {
        runStore.checkpoint(state, runStore.lastSeq());
      },
      now: host.now,
      runId,
      // 受管运行的恢复也必须保持执行上下文注入（managed.json 是既有运行类型的持久标记）。
      ...(managedResume ? { managedRun: true, temporaryBase: registration.temporaryBase, taskMaterials: registration.taskMaterials } : {}),
      ...host.runtimeExportOptions(),
      ...runtimeLimitOptions(managedResumeBudget),
    });
    const entry: ActiveRun = {
      runId,
      graphId: meta.graphId,
      branchId: meta.branchId,
      dir,
      runtime,
      runStore,
      metaStore,
      tools,
      release,
      status: "running",
      promise: null,
      managed: managedResume,
    };

    const resumedRawTarget = meta.target ?? { mode: "full" };
    const resumedTarget = managedResume ? managedExecTarget(resumedRawTarget) : resumedRawTarget;
    const invocation: RunInvocation = {
      graphId: meta.graphId,
      branchId: meta.branchId,
      target: resumedTarget,
      goal: meta.goal,
      budget: effectiveBudget,
      ...(invocationExtraGrant !== undefined ? { grantExtraBudgetUsd: invocationExtraGrant } : {}),
    };

    if (!existsSync(stateFile)) {
      // 闸门挂起发生在批次中途且尚未落检查点时，按普通运行重建，闸门将按幂等记录或重新询问处理。
      metaStore.updateStatus("running", undefined, { clearEndedAt: true });
      updateRunIndex(host, runId, { status: "running", updatedAt: host.now(), endedAt: null });
      host.activeRuns.set(runId, entry);
      entry.promise = runtime
        .run(invocation)
        .then(async (report) => {
          await finalizeRun(host, entry, report);
          return report;
        })
        .catch((err) => markRunFailed(host, entry, err))
        .finally(() => {
          entry.release();
          host.activeRuns.delete(runId);
          flushTerminalLifecycle(host, entry);
        });
      return { resumed: true };
    }

    const cp = JSON.parse(readFileSync(stateFile, "utf8")) as {
      seq?: number;
      state: import("@calcite/contract").RuntimeStateSnapshot;
    };
    metaStore.updateStatus("running", undefined, { clearEndedAt: true });
    updateRunIndex(host, runId, { status: "running", updatedAt: host.now(), endedAt: null });
    host.activeRuns.set(runId, entry);
    entry.promise = runtime
      .resumeFromCheckpoint(invocation, cp.state)
      .then(async (report) => {
        await finalizeRun(host, entry, report);
        return report;
      })
      .catch((err) => markRunFailed(host, entry, err))
      .finally(() => {
        entry.release();
        host.activeRuns.delete(runId);
        flushTerminalLifecycle(host, entry);
      });
    return { resumed: true };
  } catch (err) {
    host.activeRuns.delete(runId);
    release();
    throw err;
  }
}
