/**
 * Turn claim execution & compound CommanderPort wrapper extracted from `host/index.ts`
 * to keep every module cohesive and <= 800 lines.
 */
import {
  canonicalDeepEqual,
  canonicalJson,
  type Governance as G,
} from "@calcite/contract";
import { canWriteGovernanceCabinet } from "@calcite/node-agent";
import { assertCreatedJudgesHaveInput, memberAddress } from "@calcite/graph";
import { unifiedAccount } from "../accounting.ts";
import {
  fixedTeamPort,
  type CommanderSpawnEphemeralInput,
  type HostCommanderPort,
  type TeamContext,
} from "../commander-port.ts";
import type { EphemeralWorkerPool } from "../ephemeral-pool.ts";
import {
  providerHealthFromAvailability,
  resolveCommanderDiffusionPolicy,
} from "../load-balancer.ts";
import { getMissionCabinetView, rootOrderIdFor } from "../mission-vault.ts";
import { edit } from "../order.ts";
import { childWaitState } from "../scheduler.ts";
import { ancestorExpired, batch } from "../store.ts";
import { deriveThreads, pendingChildThreadsFor, returnedEscalationsFor } from "../threads.ts";
import type { createHostMutations } from "./host-mutations.ts";
import type { createHostPrearranged } from "./host-prearranged.ts";
import type { HostRecoveryApi } from "./host-recovery.ts";
import type {
  HostQueriesApi,
  HostRuntimeContext,
  TeamTurn,
  TurnMeter,
} from "./host-types.ts";

const TERMINAL_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "accepted",
  "cancelled",
  "superseded",
  "completed",
  "failed",
  "stopped",
]);

export function createHostTurnRunner(deps: {
  ctx: HostRuntimeContext;
  queries: HostQueriesApi;
  recovery: HostRecoveryApi;
  mutations: ReturnType<typeof createHostMutations>;
  prearranged: ReturnType<typeof createHostPrearranged>;
  ephemeralPool: EphemeralWorkerPool;
  activeOrderIds: Set<string>;
  gcTerminalOrders: (reason?: string) => number;
}) {
  const {
    ctx,
    queries,
    recovery,
    mutations,
    prearranged,
    ephemeralPool,
    activeOrderIds,
    gcTerminalOrders,
  } = deps;
  const {
    workspace,
    domain,
    graphId,
    branchId,
    controller,
    prefabs,
    archive,
    scheduler,
    store,
    kernel,
    now,
    policySource,
    revision,
    topology,
    policyFor,
  } = ctx;
  const roundRobinCursors = new Map<string, number>();

  function createTurnPort(
    portDeps: TeamContext,
    initialCtx: G.TurnContext,
    inboxIds: readonly string[],
    onBoardPosted: () => void,
  ): HostCommanderPort {
    const baseCtx: G.TurnContext = structuredClone(initialCtx);
    const basePort = fixedTeamPort(portDeps, baseCtx, inboxIds);
    let currentRevision = baseCtx.revision;

    const portFor = (callCtx: G.TurnContext): HostCommanderPort => {
      if (callCtx.revision > baseCtx.revision && callCtx.revision === currentRevision) {
        const { actor, orderId, attempt, lease } = callCtx;
        if (
          canonicalDeepEqual(
            { actor, orderId, attempt, lease },
            { actor: baseCtx.actor, orderId: baseCtx.orderId, attempt: baseCtx.attempt, lease: baseCtx.lease },
          )
        ) {
          return fixedTeamPort(portDeps, { ...baseCtx, revision: currentRevision }, []);
        }
      }
      return basePort;
    };

    const runWrite = async <T extends G.Receipt>(
      callCtx: G.ToolCall,
      invoke: (p: HostCommanderPort) => Promise<T>,
    ): Promise<T> => {
      const receipt = await invoke(portFor(callCtx));
      if (typeof receipt?.revision === "number" && receipt.revision > currentRevision) {
        currentRevision = receipt.revision;
      }
      return receipt;
    };

    return {
      inspectScope: (c, workerRef) => portFor(c).inspectScope(c, workerRef),
      listCapabilities: (c, query) => portFor(c).listCapabilities(c, query),
      postBoardMessage: async (c, input) => {
        const res = await portFor(c).postBoardMessage(c, input);
        onBoardPosted();
        return res;
      },
      spawnEphemeralWorker: (c, spec) => portFor(c).spawnEphemeralWorker(c, spec),
      updatePlan: (c, input) => runWrite(c, (p) => p.updatePlan(c, input)),
      organizeScope: (c, intents) => runWrite(c, (p) => p.organizeScope(c, intents)),
      issueOrder: (c, stepId, objective, criteria, limits, references) =>
        runWrite(c, (p) => p.issueOrder(c, stepId, objective, criteria, limits, references)),
      runStep: (c, stepId, target) => runWrite(c, (p) => p.runStep(c, stepId, target)),
      report: (c, submission) => runWrite(c, (p) => p.report(c, submission)),
      review: (c, target, decision) => runWrite(c, (p) => p.review(c, target, decision)),
      reviewStep: (c, stepId, runId, decision) => runWrite(c, (p) => p.reviewStep(c, stepId, runId, decision)),
      requestSupport: (c, request) => runWrite(c, (p) => p.requestSupport(c, request)),
      resolveRequest: (c, resolution) => runWrite(c, (p) => p.resolveRequest(c, resolution)),
      wait: (c, stepIds, untilMs) => runWrite(c, (p) => p.wait(c, stepIds, untilMs)),
    };
  }

  function spawnForOrder(orderId: string, spec: CommanderSpawnEphemeralInput) {
    const order = store.snapshot().orders.get(orderId)?.order;
    if (!order) throw new Error(`找不到目标任务：${orderId}`);
    if (TERMINAL_ORDER_STATUSES.has(order.status)) {
      throw new Error(`任务 ${orderId} 已处于终态（${order.status}），不能继续派生临时工人`);
    }
    if (spec.workerId) {
      return ephemeralPool.upsertForStep({
        ...spec,
        workerId: spec.workerId,
        orderId,
        maxOrderWorkers: order.limits.maxNodes,
      });
    }
    return ephemeralPool.spawn({
      ...spec,
      orderId,
      maxOrderWorkers: order.limits.maxNodes,
    });
  }

  async function executeClaim(
    claim: G.Claim,
    decide: (turn: TeamTurn) => Promise<void>,
  ): Promise<void> {
    const turnCtx = claim.ctx;
    let budgetCallId: string | undefined;
    try {
      const s = store.snapshot();
      const current = s.orders.get(turnCtx.orderId)!;
      turnCtx.revision = current.order.revision;
      const messages = claim.triggers.flatMap((t) => (t.kind === "message" ? [s.messages.get(t.envelopeId)!] : []));
      const expiredHit = ancestorExpired(s, turnCtx.orderId, now());
      if (expiredHit) {
        const key = "expire/" + turnCtx.orderId + "/" + turnCtx.lease;
        const expired = edit(current);
        expired.order.status = "running";
        delete expired.wait;
        if (expired.order.hold !== "paused") expired.order.hold = "blocked";
        expired.order.blockedByDeadlineMs = expiredHit.deadlineMs;
        store.commit({ kind: "turn", ctx: turnCtx }, batch(domain, key, key, expired));
        workspace.onTurnEvent?.({
          domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
          at: now(), type: "cancel", source: "order-expired",
        });
        return;
      }

      const costMeter = queries.orderCostMeter?.(turnCtx.orderId, s);
      if (costMeter?.exceeded) {
        const detail = `订单 ${turnCtx.orderId} 累计成本 ${costMeter.spentMicros} 微美元已达熔断上限 ${costMeter.maxCostMicros} 微美元`;
        recovery.parkTurn(turnCtx, current, {
          reason: "budget",
          detail,
          progressed: false,
          idleTurns: current.idleTurns ?? 0,
        });
        workspace.onTurnEvent?.({
          domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
          at: now(), type: "budget", state: "paused", reason: detail,
        });
        return;
      }

      const statsBefore = recovery.progressStats(s, turnCtx.orderId);
      const stepsBefore = s.orders.get(turnCtx.orderId)?.steps.length ?? 0;
      const goalsBefore = s.orders.get(turnCtx.orderId)?.goals.length ?? 0;
      const idleBefore = current.idleTurns ?? 0;
      const next = edit(current);
      const key = "claim/" + turnCtx.orderId + "/" + turnCtx.lease;
      next.order.status = "running";
      delete next.wait;
      delete next.order.hold;
      next.idleTurns = messages.length ? 0 : idleBefore;
      store.commit({ kind: "turn", ctx: turnCtx }, batch(domain, key, key, next));
      turnCtx.revision = next.order.revision;
      workspace.onTurnEvent?.({
        domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
        at: now(), type: "claim", revision: turnCtx.revision,
        triggers: claim.triggers.map((t) => t.kind),
      });

      const balance = s.ledger.accounts.get(turnCtx.orderId);
      const budget = workspace.turnBudget?.({
        order: next.order,
        actor: turnCtx.actor,
        triggers: claim.triggers,
        inputBytes: Buffer.byteLength(canonicalJson({
          order: next.order, steps: next.steps, goals: next.goals, messages: messages.map((m) => m.payload),
        }), "utf8"),
        availableMicros: balance?.available ?? 0,
        lease: turnCtx.lease,
      });
      if (budget !== undefined) {
        if (!budget.ok) {
          recovery.parkTurn(turnCtx, store.snapshot().orders.get(turnCtx.orderId)!, {
            reason: "budget", detail: budget.reason, progressed: false, idleTurns: idleBefore,
          });
          workspace.onTurnEvent?.({
            domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
            at: now(), type: "budget", state: "paused", reason: budget.reason,
          });
          return;
        }
        const reserved = workspace.modelCalls?.reserve({
          callId: budget.callId,
          accountId: turnCtx.orderId,
          kind: budget.kind,
          governanceAvailableMicros: balance?.available ?? 0,
          inputTokens: budget.inputTokens,
          maxOutputTokens: budget.maxOutputTokens,
          rates: budget.rates,
          now: now(),
          ...(idleBefore > 0 || next.order.attempt > 1 ? { retryOf: "attempt/" + next.order.attempt + "/" + idleBefore } : {}),
        });
        if (reserved !== undefined) {
          if (!reserved.ok) {
            recovery.parkTurn(turnCtx, store.snapshot().orders.get(turnCtx.orderId)!, {
              reason: "budget", detail: reserved.reason, progressed: false, idleTurns: idleBefore,
            });
            workspace.onTurnEvent?.({
              domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
              at: now(), type: "budget", state: "paused", reason: reserved.reason,
            });
            return;
          }
          budgetCallId = budget.callId;
          workspace.onTurnEvent?.({
            domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
            at: now(), type: "budget", state: "reserved", callId: budget.callId,
            micros: reserved.micros, kind: budget.kind,
          });
        }
      }

      const children = [...s.orders.values()].filter((w) => w.order.parent?.orderId === turnCtx.orderId).map((w) => w.order);
      const childIdSet = new Set(children.map((o) => o.id));
      const reports = [...s.reports.values()].filter((r) => childIdSet.has(r.orderId));
      const threadScope = new Set<string>([turnCtx.orderId, ...childIdSet]);
      const threads = deriveThreads(s, { orderIds: threadScope });
      const pendingChildThreads = pendingChildThreadsFor(s, turnCtx.orderId);
      const returnedEscalations = returnedEscalationsFor(s, turnCtx.orderId);
      const requests = [...s.requests.values()].filter((r) =>
        r.orderId === turnCtx.orderId || (r.recipient !== "user" && canonicalDeepEqual(r.recipient, turnCtx.actor)),
      );
      const beforeRevision = turnCtx.revision;
      const portDeps: TeamContext = {
        domain,
        store,
        members: queries.members,
        revision,
        graph: topology,
        checkReferences: queries.resolveReferences,
        capabilities: queries.capabilities,
        allPrefabIds: queries.allPrefabIds,
        prefabHashes: queries.prefabHashes,
        inspectWorker: async (uid) => {
          const node = topology().nodes[uid];
          if (node?.primitive !== "worker") throw new Error(`节点 ${uid} 不支持工作参数，请选择工作节点`);
          const { persona, model, provider, thinkingLevel, maxTokens, cabinetMounts } = prefabs.resolveInstance(node);
          return {
            defaults: { persona, model, provider, thinkingLevel, maxTokens },
            ...(cabinetMounts?.length ? { cabinetMounts: cabinetMounts.map((id) => "cabinetId://" + id) } : {}),
            models: await controller.workerModels(),
          };
        },
        validateBatch: (ops) => {
          const graph = topology();
          assertCreatedJudgesHaveInput(graph, ops, prefabs);
          if (ops.some((op) => op.op === "patch_node_overrides" && op.patch.model)) {
            controller.validateWorkerModels(graph, ops);
          }
        },
        invalidateStepOutput: (nodeUid, reason) => archive.invalidateSlot(graphId, branchId, nodeUid, { reason }).then(() => undefined),
        policy: policySource,
        humanFinalReview: (orderId) => policyFor(orderId)?.humanFinalReview === true,
        modelAccount: queries.modelAccount,
        runCostHistoryMicros: (nodeUid) => {
          try {
            return archive.listEntries(graphId, branchId, nodeUid)
              .filter((entry) => entry.status !== "waiting" && Number.isFinite(entry.cost?.estimatedUsd))
              .map((entry) => Math.ceil((entry.cost?.estimatedUsd ?? 0) * 1e6))
              .filter((micros) => Number.isSafeInteger(micros) && micros > 0);
          } catch {
            return [];
          }
        },
        availableMicros: (orderId, orderAvailable) => {
          const bal = store.snapshot().ledger.accounts.get(orderId);
          return unifiedAccount(
            bal ?? { orderId, authorized: 0, available: orderAvailable, reserved: 0, spent: 0 },
            queries.modelAccount(orderId),
          ).available;
        },
        ephemeralWorkers: (orderId) => ephemeralPool.list(orderId),
        spawnEphemeralWorker: (orderId, spec) => spawnForOrder(orderId, spec),
        postBoardMessage: (input) => mutations.postBoardMessage({
          ...input,
          rootGraphId: graphId,
          branchId,
        }),
        actorLabel: (actor) => {
          if (actor.kind === "assistant") return "助手";
          const member = ctx.getIndex().byAddress.get(memberAddress(actor));
          if (member?.commanderId) return member.commanderId;
          return topology().nodes[actor.nodeUid]?.overrides.label?.trim() || actor.nodeUid;
        },
        checkCostCircuitBreaker: (orderId) => {
          const meter = queries.orderCostMeter?.(orderId);
          if (meter?.exceeded) {
            throw new Error(
              `订单 ${orderId} 累计成本 ${meter.spentMicros} 微美元已达上限 ${meter.maxCostMicros} 微美元，已熔断新派发`,
            );
          }
        },
        diffusionPolicy: (actor) => resolveCommanderDiffusionPolicy(topology(), prefabs, actor),
        providerHealth: (providerId) => providerHealthFromAvailability(workspace.availability, providerId, now()),
        workerErrorRate: (nodeUid) => {
          try {
            const recent = archive.listEntries(graphId, branchId, nodeUid)
              .filter((entry) => entry.status === "completed" || entry.status === "failed")
              .slice(-10);
            if (recent.length === 0) return 0;
            const failed = recent.filter((entry) => entry.status === "failed").length;
            return failed / recent.length;
          } catch {
            return 0;
          }
        },
        roundRobinCursors,
        derive: kernel.derive,
        authorize: kernel.authorize,
        now,
      };
      let boardPostedInTurn = false;
      const port = createTurnPort(portDeps, turnCtx, messages.map((m) => m.id), () => {
        boardPostedInTurn = true;
      });
      const meter: TurnMeter = {};
      let failure: unknown;
      try {
        const direct = queries.members(turnCtx.actor);
        const policy = policyFor(turnCtx.orderId);
        const graph = topology();
        const busy = new Set<string>();
        let parallelism = next.order.limits.parallelism;
        let parent = next.order.parent;
        while (parent) {
          const ancestor = s.orders.get(parent.orderId)?.order;
          if (!ancestor) break;
          parallelism = Math.min(parallelism, ancestor.limits.parallelism);
          parent = ancestor.parent;
        }
        for (const row of s.orders.values()) {
          if (row.order.status !== "running" && row.order.status !== "issued") continue;
          if (row.order.assignee.kind === "commander") busy.add(row.order.assignee.incarnation);
          for (const step of row.steps) {
            if (step.status === "running" && step.assignee.kind !== "assistant") busy.add(step.assignee.incarnation);
          }
        }
        const teamBrief: G.TeamBrief = {
          mode: next.order.mode,
          creation: policy?.allowCreation,
          delegation: policy?.allowDelegation,
          issuer: next.order.issuer.kind === "assistant" ? "助手" : next.order.issuer.nodeUid,
          ...(next.order.deadlineMs !== undefined ? { deadlineMs: next.order.deadlineMs } : {}),
          ...(next.order.deadlineSource !== undefined ? { deadlineSource: next.order.deadlineSource } : {}),
          parallelism,
          ...(controller.managedReadCapacity?.(graphId, branchId, next.order.limits.parallelism)
            ?? { active: 0, queued: 0, writeBlocked: false }),
          members: direct.filter((m) => m.active && !m.key.chamberPath.length).map((m) => ({
            uid: m.key.nodeUid,
            role: m.commanderId ? "commander" : "worker",
            label: graph.nodes[m.key.nodeUid]?.overrides.label?.trim() || undefined,
            prefab: graph.nodes[m.key.nodeUid]?.prefabId,
            busy: busy.has(m.incarnation),
          })),
        };
        const rootOrderId = rootOrderIdFor(s.orders, turnCtx.orderId);
        const missionCabinet = getMissionCabinetView(workspace.vault, rootOrderId, { writable: true });
        const mountedCabinets = (() => {
          if (!workspace.vault) return undefined;
          const tree = workspace.vault.listTree();
          const list: { id: string; title: string; folder: string; writable: boolean }[] = [];
          const seen = new Set<string>();
          if (missionCabinet) {
            seen.add(missionCabinet.cabinetId);
            list.push({
              id: missionCabinet.cabinetId,
              title: missionCabinet.title,
              folder: missionCabinet.folderPath,
              writable: true,
            });
          }
          if (turnCtx.actor.kind === "assistant") {
            const graphCabinets = (tree.cabinets ?? []).filter((c) => !c.graphId || c.graphId === graphId);
            for (const c of graphCabinets) {
              if (seen.has(c.id)) continue;
              seen.add(c.id);
              list.push({ id: c.id, title: c.title, folder: c.folder, writable: c.category === "mission" });
            }
          } else {
            const node = graph.nodes[turnCtx.actor.nodeUid];
            const resolved = node ? prefabs.resolveInstance(node) : undefined;
            const ids = resolved?.cabinetMounts ?? [];
            const writable = !!resolved && canWriteGovernanceCabinet(resolved);
            for (const id of ids) {
              if (seen.has(id)) continue;
              const c = tree.cabinets?.find((item) => item.id === id);
              if (c) {
                seen.add(c.id);
                list.push({ id: c.id, title: c.title, folder: c.folder, writable });
              }
            }
          }
          return list.length ? list : undefined;
        })();
        const prearrangedReady = prearranged.evaluatePrearranged(turnCtx.orderId).unlocked;
        const activeEphemeral = ephemeralPool.list(turnCtx.orderId);
        await decide({
          ctx: turnCtx,
          state: next,
          members: direct,
          teamBrief,
          reports,
          children,
          requests,
          messages,
          threads,
          pendingChildThreads,
          returnedEscalations,
          ...(mountedCabinets ? { mountedCabinets } : {}),
          ...(missionCabinet ? { missionCabinet } : {}),
          ...(activeEphemeral.length > 0 ? { ephemeralWorkers: activeEphemeral } : {}),
          ...(s.boardMessages?.length ? { boardMessages: s.boardMessages.slice(-20) } : {}),
          ...(prearrangedReady.length > 0 ? { prearrangedReady } : {}),
          ...queries.turnReferences(next),
          readJournal: () => store.readJournal(next.order.id),
          artifacts: queries.runArtifacts(next),
          childReports: queries.childReportEvidence(children),
          port,
          meter,
        });
      } catch (err) {
        failure = err;
      }

      const deferredCheck = meter.deferred === true ||
        (failure instanceof Error && /用户对话优先|治理回合延后/.test(failure.message));
      if (failure === undefined && !deferredCheck) {
        await prearranged.dispatchPostTurnPrearranged(turnCtx, portDeps, queries);
      }

      // If turn handled inbox exclusively via peer `postBoardMessage` (no order revision bump),
      // consume delivered inbox messages cleanly so board peer messaging does not loop or fail.
      if (failure === undefined && !deferredCheck && boardPostedInTurn && messages.length > 0) {
        const snapNow = store.snapshot();
        const curNow = snapNow.orders.get(turnCtx.orderId);
        const unconsumed = messages.map((m) => m.id).filter((id) => !snapNow.consumed.has(id));
        if (curNow && unconsumed.length > 0 && recovery.canUpdateIdle(curNow)) {
          const ackWrite = edit(curNow);
          ackWrite.idleTurns = 0;
          const ackKey = "board-ack/" + turnCtx.orderId + "/" + turnCtx.lease;
          const ackChange = batch(domain, ackKey, ackKey, ackWrite);
          ackChange.consumedIds = unconsumed;
          store.commit({ kind: "turn", ctx: { ...turnCtx, revision: curNow.order.revision } }, ackChange);
        }
      }

      const afterState = store.snapshot();
      const after = afterState.orders.get(turnCtx.orderId)!;
      const statsAfter = recovery.progressStats(afterState, turnCtx.orderId);
      const progressed = statsAfter.digest !== statsBefore.digest || boardPostedInTurn;

      const deferred = meter.deferred === true ||
        (failure instanceof Error && /用户对话优先|治理回合延后/.test(failure.message));
      if (deferred) {
        if (meter.deferred !== true) {
          meter.deferred = true;
          meter.deferReason = failure instanceof Error ? failure.message : "用户对话优先";
        }
        recovery.settleBudget(budgetCallId, meter, turnCtx, "用户对话优先，模型用量未知");
        const reopened = store.snapshot().orders.get(turnCtx.orderId)!;
        const restoredIdle = messages.length ? 0 : idleBefore;
        if (
          recovery.canUpdateIdle(reopened) &&
          ((reopened.idleTurns ?? 0) !== restoredIdle || reopened.order.hold !== undefined || reopened.wait !== undefined)
        ) {
          const restore = edit(reopened);
          restore.idleTurns = restoredIdle;
          delete restore.order.hold;
          delete restore.wait;
          const restoreKey = "defer/" + turnCtx.orderId + "/" + turnCtx.lease;
          store.commit(
            { kind: "turn", ctx: { ...turnCtx, revision: reopened.order.revision } },
            batch(domain, restoreKey, restoreKey, restore),
          );
        }
        workspace.onTurnEvent?.({
          domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
          at: now(), type: "defer", reason: meter.deferReason ?? "用户对话优先", idleTurns: restoredIdle,
        });
        return;
      }

      recovery.settleBudget(budgetCallId, meter, turnCtx, "回合结束但模型用量未知");
      if (failure !== undefined) {
        const attemptsLeft = Math.max(0, after.order.limits.maxAttempts - after.order.attempt);
        const idle = progressed ? 0 : Math.min(after.order.limits.maxIdleTurns, (after.idleTurns ?? 0) + 1);
        workspace.onTurnEvent?.({
          domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
          at: now(), type: "failure",
          reason: `${(failure instanceof Error ? failure.message : String(failure)).slice(0, 240)}；剩余重试额度 ${attemptsLeft}`,
          progressed, idleTurns: idle,
        });
        if (meter.cancelSource !== undefined) {
          workspace.onTurnEvent?.({
            domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
            at: now(), type: "cancel", source: meter.cancelSource,
          });
        }
        if (meter.yielded === true && progressed) {
          recovery.resetIdle(turnCtx, after, "yield");
        } else {
          recovery.parkTurn(turnCtx, after, {
            reason: "failure", progressed, idleTurns: idle,
            detail: (failure instanceof Error ? failure.message : String(failure)).slice(0, 300),
          });
          throw failure;
        }
      } else {
        const waiting = childWaitState(afterState, turnCtx.orderId);
        if (waiting.waiting && !waiting.pendingDecision && after.order.hold === undefined) {
          recovery.parkChildWait(turnCtx, waiting.stepIds, messages.map((message) => message.id));
        }
        if (!waiting.waiting && after.order.revision === beforeRevision && messages.length) {
          throw new Error("当前回合未处理收件，请重新领取任务");
        }
        const noProgress = !progressed;
        const planEstablished =
          (stepsBefore === 0 && after.steps.length > 0) ||
          (goalsBefore === 0 && after.goals.length > 0);
        if (waiting.waiting) {
          // 已进入/保持等待子单
        } else if (progressed) {
          recovery.resetIdle(turnCtx, after, "progress");
        } else if (planEstablished) {
          // 首次建立计划（目标或步骤）不计为空转
        } else if (noProgress && !after.order.hold && after.order.status === "running") {
          const idle = Math.min(after.order.limits.maxIdleTurns, (after.idleTurns ?? 0) + 1);
          const explicitHandoffWait =
            statsAfter.noWork &&
            after.steps.length === 0 &&
            after.handoff !== undefined &&
            after.handoff.revision === after.order.revision;
          if (idle >= after.order.limits.maxIdleTurns || statsAfter.noWork) {
            const parkCap = Math.max(1_000, workspace.parkCapMs ?? 300_000);
            recovery.parkTurn(turnCtx, after, {
              reason: "idle",
              progressed,
              idleTurns: idle,
              ...(explicitHandoffWait ? { untilMs: now() + Math.min(parkCap, 30_000) } : {}),
              detail: statsAfter.noWork ? "没有可推进的步骤" : `连续 ${idle} 轮没有推进`,
            });
          } else {
            recovery.recordIdle(turnCtx, after, idle);
          }
        }
      }
    } finally {
      const latest = store.snapshot().orders.get(turnCtx.orderId);
      if (latest && TERMINAL_ORDER_STATUSES.has(latest.order.status)) {
        ephemeralPool.gcOrder(turnCtx.orderId, `order-${latest.order.status}`);
      }
      gcTerminalOrders("order-terminal");
      workspace.onTurnEvent?.({
        domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
        at: now(), type: "release",
        ...(latest?.wait !== undefined ? { waitUntilMs: latest.wait.untilMs } : {}),
      });
      scheduler.release(turnCtx);
      activeOrderIds.delete(turnCtx.orderId);
    }
  }

  return { executeClaim };
}
