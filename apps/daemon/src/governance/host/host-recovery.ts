import {
  canonicalDeepEqual,
  canonicalJson,
  sha256Hex,
  type Governance as G,
} from "@calcite/contract";
import { runWithPathSandboxWriteAllowlist } from "@calcite/node-agent";
import { actionRunId, collectSubtreeOrderIds } from "../managed-run.ts";
import { applyAutoVerifyOutcome, runAutoVerifyForCompletedStep } from "../auto-verify.ts";
import { rootOrderIdFor } from "../mission-vault.ts";
import { edit, isBudgetedOrder, refreshSteps } from "../order.ts";
import { createRequest, digestOfRequestInput } from "../requests.ts";
import { batch, type Projection } from "../store.ts";
import { pendingChildThreadsFor, returnedEscalationsFor } from "../threads.ts";
import { isEphemeralRunRequest, type HostEphemeralRunsApi } from "./host-ephemeral-runs.ts";
import {
  MAX_RUN_START_ATTEMPTS,
  MAX_UNKNOWN_RUN_CHECKS,
  type HostQueriesApi,
  type HostRuntimeContext,
  type TurnMeter,
} from "./host-types.ts";

export interface HostRecoveryApi {
  progressStats: (s: Projection, orderId: string) => { digest: string; noWork: boolean; pendingEffects: number };
  parkTurn: (
    ctx: G.TurnContext,
    after: G.OrderWrite,
    input: {
      reason: "idle" | "budget" | "failure";
      detail: string;
      progressed: boolean;
      untilMs?: number;
      idleTurns?: number;
    },
  ) => void;
  canUpdateIdle: (current: G.OrderWrite) => boolean;
  parkChildWait: (ctx: G.TurnContext, stepIds: readonly string[], inbox: readonly string[]) => void;
  resetIdle: (ctx: G.TurnContext, current: G.OrderWrite, cause: string) => void;
  recordIdle: (ctx: G.TurnContext, current: G.OrderWrite, idle: number) => void;
  settleBudget: (callId: string | undefined, meter: TurnMeter, ctx: G.TurnContext, context: string) => void;
  reconcile: () => Promise<string | undefined>;
}

export function createHostRecovery(
  ctx: HostRuntimeContext,
  queries: HostQueriesApi,
  ephemeralRuns?: HostEphemeralRunsApi,
): HostRecoveryApi {
  const {
    workspace,
    domain,
    graphId,
    branchId,
    archive,
    store,
    effects,
    runs,
    now,
    assertOpen,
    setRecovering,
  } = ctx;

  /**
   * 同一 (orderId, digest) 的求助时间窗去重。
   * 仅按 pending 去重时，根解决求助后子指挥官被唤醒会重复生成同一请求（A 复验的 support 风暴）。
   * 窗口内同摘要不再新建；窗口外的再次求助必须追加次数改用新摘要，不得复用已解决申请的 digest。
   */
  const supportDedupe = new Map<string, { at: number; requestId: string }>();
  const supportDedupeWindowMs = Math.max(1_000, workspace.parkCapMs ?? 300_000);
  /** 同一效果连续启动失败计数（只在内存）：区分瞬时不可用与确定性拒绝。 */
  const startFailures = new Map<string, { count: number; reason: string }>();
  /** 同一效果连续无法确认终态的核对次数（只在内存）：有限核对后失败收口。 */
  const unknownChecks = new Map<string, number>();

  /**
   * 只把“有效进展”计入摘要：执行状态、子单、报告与申请结果。
   * 计划文本/步骤 id/assignee 的重写不算进展；pending/ready 是计划派生状态，也不能刷新进展。
   */
  function progressStats(s: Projection, orderId: string): { digest: string; noWork: boolean; pendingEffects: number } {
    const write = s.orders.get(orderId);
    if (!write) return { digest: "", noWork: true, pendingEffects: 0 };
    const children = [...s.orders.values()]
      .filter((w) => w.order.parent?.orderId === orderId)
      .map((w) => [w.order.id, w.order.status, w.order.attempt]);
    // 仅执行态步骤计入摘要：running/review/accepted/blocked 或已绑定执行。
    // 计划重写只会新增/替换 pending/ready 步骤，不能算作推进。
    const stepDigest = write.steps
      .filter((step) =>
        step.execution !== undefined ||
        step.status === "running" ||
        step.status === "review" ||
        step.status === "accepted" ||
        step.status === "blocked",
      )
      .map((step) => [
        step.id,
        step.status,
        step.execution?.kind ?? null,
        step.execution?.kind === "run" ? step.execution.runId : step.execution?.orderId ?? null,
      ]);
    const reports = [...s.reports.values()]
      .filter((r) => r.orderId === orderId)
      .map((r) => [r.id, r.seq, r.final, r.kind ?? null]);
    const childOrderIds = new Set(children.map((c) => c[0] as string));
    const rulings = [...s.rulings.entries()]
      .filter(([reportId]) => {
        const rep = s.reports.get(reportId);
        return rep !== undefined && (rep.orderId === orderId || childOrderIds.has(rep.orderId));
      })
      .map(([reportId, list]) => [reportId, list.length]);
    const requests = [...s.requests.values()]
      .filter((r) => r.orderId === orderId || childOrderIds.has(r.orderId))
      .map((r) => [r.id, r.state, r.revision]);
    // 已登记但尚无回执的效果是“在途工作”，既算进展也禁止停泊（否则图效果会因 hold 失败）。
    const pendingList = [...s.effects.values()]
      .filter((e) => e.orderId === orderId)
      .map((e) => [e.effectId, s.results.get(e.effectId)?.state ?? "pending"]);
    const pendingEffects = pendingList.filter(([, state]) => state === "pending" || state === "unknown").length;
    const digest = sha256Hex(canonicalJson({
      // issued→running 是领取自身的状态跃迁，不算有效进展。
      status: write.order.status === "issued" ? "running" : write.order.status,
      attempt: write.order.attempt,
      activeReportId: write.order.activeReportId ?? null,
      steps: stepDigest,
      children,
      reports,
      rulings,
      requests,
      effects: pendingList,
    }));
    const hasPendingManagement = pendingChildThreadsFor(s, orderId).length > 0 ||
      returnedEscalationsFor(s, orderId).length > 0;
    return {
      digest,
      noWork: pendingEffects === 0 && !hasPendingManagement &&
        !write.steps.some((step) => step.status === "running" || step.status === "ready"),
      pendingEffects,
    };
  }

  /** createRequest 只允许根任务的求助显式指定 user；其余按父子关系默认寻址。 */
  function supportRequestOptions(order: G.Order): { recipient?: "user" } {
    return order.parent === undefined && canonicalDeepEqual(order.assignee, order.issuer)
      ? { recipient: "user" }
      : {};
  }

  /**
   * 保存下一待办并释放占用：权限申请仍按直属关系上送，而不是静默空转。
   * actionId 带租约，重复领取不会重复申请；store 去重保证幂等。
   * 停泊等待必须有界（常态短退避；达到上限也只到 now + parkCap，绝不停到订单 deadline），
   * 事件或聊天结束可通过 wake 提前重新领取。
   */
  function parkTurn(
    turnCtx: G.TurnContext,
    after: G.OrderWrite,
    input: {
      reason: "idle" | "budget" | "failure";
      detail: string;
      progressed: boolean;
      untilMs?: number;
      idleTurns?: number;
    },
  ): void {
    if (["accepted", "cancelled", "superseded"].includes(after.order.status)) return;
    if (after.order.hold && after.order.hold !== "waiting") return;
    const idle = input.idleTurns ?? after.idleTurns ?? 0;
    const maxIdle = after.order.limits.maxIdleTurns;
    const exhausted = input.reason !== "budget" && idle >= maxIdle;
    const parkCap = Math.max(1_000, workspace.parkCapMs ?? 300_000);
    // 预算暂停只能由用户/上级恢复：按停泊上限等待，避免每 5s 醒来重复提交。
    // 失败/空转保留短退避，便于上级在下一轮及时看到问题。
    const targetUntil = input.reason === "budget" || exhausted
      ? now() + parkCap
      : now() + Math.max(250, Math.min(5_000, 250 * Math.max(1, idle)));
    // 保留技术退避自身原始唤醒时刻；硬截止由调度器通过 nextWakeAt 动态叠加，
    // 这样解除截止或“先缩短后延期”都不会丢失或截断原始技术退避。
    const untilMs = input.untilMs ?? targetUntil;
    // 动作编号必须带租约：同一任务连续预算暂停时内容（wait.untilMs/idle）会变化，
    // 固定 actionId 会被存储以“同一动作编号内容不一致”拒绝，导致永远停不下来。
    const actionId = input.reason === "budget"
      ? "budget/" + turnCtx.orderId + "/" + turnCtx.lease
      : "park/" + turnCtx.orderId + "/" + turnCtx.lease;
    const parked = edit(after);
    parked.order.hold = "waiting";
    parked.wait = { stepIds: [], untilMs };
    if (input.progressed) parked.idleTurns = 0;
    else parked.idleTurns = idle;
    const c = batch(domain, actionId, sha256Hex(canonicalJson([turnCtx.orderId, input.reason, idle, input.detail])), parked);
    if ((exhausted || input.reason === "budget")) {
      // 同一任务只保留一份待决求助：真实无进展达到上限后不因每次唤醒重复刷屏。
      const pendingSupport = [...store.snapshot().requests.values()].some((request) =>
        request.orderId === after.order.id && request.state === "pending" && request.input.kind === "support");
      // 子任务的求助必须显式带上直属上级的 OrderWrite；否则 createRequest 会以
      // “缺少对应的上级委派”拒绝，parkTurn 在提交停泊前抛错，订单会被调度器每 5s
      // 重新领取并反复失败（A 复验里的同域 run 空转环）。
      const parentRef = after.order.parent;
      const parentWrite = parentRef ? store.snapshot().orders.get(parentRef.orderId) : undefined;
      const detail = input.reason === "budget"
        ? input.detail
        : `连续 ${idle} 轮没有推进`;
      const question = input.reason === "budget"
        ? input.detail
        : "任务连续多轮没有可推进的动作，请确认下一步。";
      const options = {
        ...supportRequestOptions(after.order),
        ...(parentWrite ? { parent: parentWrite } : {}),
      };
      // 摘要与 createRequest 同一算法；接收者按同样的默认规则推导。
      const recipient = options.recipient ??
        (parentRef ? parentWrite?.order.assignee : after.order.issuer);
      let blocked = pendingSupport;
      let support: { kind: "support"; reason: string; question: string } = {
        kind: "support", reason: detail, question,
      };
      let dedupeKey: string | undefined;
      if (!blocked && recipient !== undefined) {
        try {
          const digest = digestOfRequestInput(
            after.order.id, after.order.attempt, turnCtx.actor, recipient, support,
          );
          dedupeKey = after.order.id + ":" + digest;
          const seen = supportDedupe.get(dedupeKey);
          const withinWindow = seen !== undefined && now() - seen.at < supportDedupeWindowMs;
          const priorSame = [...store.snapshot().requests.values()].filter((request) =>
            request.orderId === after.order.id && request.input.kind === "support" &&
            request.digest === digest);
          blocked = withinWindow || priorSame.some((request) => request.state === "pending");
          // 已解决的同一摘要不得复用：再次求助时追加次数，生成新的 digest。
          if (!blocked && priorSame.length > 0) {
            const label = `（第 ${priorSame.length + 1} 次求助）`;
            support = {
              kind: "support",
              reason: `${support.reason}${label}`,
              question: `${support.question}${label}`,
            };
          }
        } catch {
          // 摘要计算失败不应阻断停泊；退回旧行为，让 createRequest 自己校验。
        }
      }
      if (!blocked) {
        try {
          const request = createRequest(after, turnCtx.actor, support, actionId, options);
          if (dedupeKey !== undefined) {
            supportDedupe.set(dedupeKey, { at: now(), requestId: request.id });
          }
          c.requests.push(request);
          c.receipt.ref = request.id;
          if (request.recipient !== "user") {
            c.outgoing.push({
              id: actionId + "/message",
              from: { ...domain, kind: "system", actionId },
              to: request.recipient,
              orderId: after.order.id,
              attempt: after.order.attempt,
              idempotencyKey: actionId + "/message",
              payload: request,
            });
          }
        } catch {
          // 上级委派记录缺失等异常状态：仍然完成停泊，不能因求助失败把任务留在空转环里。
        }
      }
    }
    store.commit({ kind: "turn", ctx: { ...turnCtx, revision: after.order.revision } }, c);
    workspace.onTurnEvent?.({
      domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
      at: now(), type: "park", reason: input.reason, untilMs, idleTurns: idle,
    });
  }

  /** 只有仍可被回合写入的任务才能更新 idle 计数（暂停/阻塞/终态一律跳过）。 */
  function canUpdateIdle(current: G.OrderWrite): boolean {
    return ["issued", "running"].includes(current.order.status) &&
      (!current.order.hold || current.order.hold === "waiting");
  }

  /**
   * 等待子单：订单所有运行中步骤都是子单、没有 ready/review 时，进入可唤醒等待。
   * 调度器不再用 continue 空转唤醒；本回合收到的消息在同一事务里记为已消费，
   * 保证「子报告或决定消息到达时唤醒一次」，新消息仍会重新触发一次领取。
   * 等待期限取订单截止时间，不提前生成 support、也不消耗 idleTurns。
   */
  function parkChildWait(
    turnCtx: G.TurnContext,
    stepIds: readonly string[],
    inbox: readonly string[],
  ): void {
    const s = store.snapshot();
    const current = s.orders.get(turnCtx.orderId);
    if (!current || !["issued", "running"].includes(current.order.status)) return;
    const inboxSet = new Set(inbox);
    const hasFreshMessage = [...s.messages.values()].some((m) => {
      if (s.consumed.has(m.id) || inboxSet.has(m.id)) return false;
      const origin = s.orders.get(m.orderId)?.order;
      if (!origin || origin.attempt !== m.attempt) return false;
      const dest = canonicalJson(m.to) === canonicalJson(origin.assignee) ? origin.id : origin.parent?.orderId;
      return dest === turnCtx.orderId && canonicalJson(current.order.assignee) === canonicalJson(m.to);
    });
    if (hasFreshMessage) return;
    const unconsumed = inbox.filter((id) => !s.consumed.has(id));
    const next = edit(current);
    next.order.hold = "waiting";
    // 纯等子单依靠事件唤醒（子报告/请示/升级回传），不再把业务 deadlineMs 复制进 wait.untilMs；
    // 有效硬截止由调度器在计算最近唤醒时刻时动态叠加。
    next.wait = { stepIds: [...stepIds] };
    next.idleTurns = 0;
    const actionId = "await/" + turnCtx.orderId + "/" + turnCtx.lease;
    const c = batch(domain, actionId,
      sha256Hex(canonicalJson([turnCtx.orderId, stepIds])), next);
    c.consumedIds = unconsumed;
    store.commit({ kind: "turn", ctx: { ...turnCtx, revision: current.order.revision } }, c);
    workspace.onTurnEvent?.({
      domain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
      at: now(), type: "park", reason: "waiting-child",
      idleTurns: 0,
    });
  }

  /** 有效进展后清零无进展计数；没有变化时不额外写修订。 */
  function resetIdle(turnCtx: G.TurnContext, current: G.OrderWrite, cause: string): void {
    if ((current.idleTurns ?? 0) === 0 || !canUpdateIdle(current)) return;
    const next = edit(current);
    next.idleTurns = 0;
    const key = "idle-reset/" + turnCtx.orderId + "/" + turnCtx.lease + "/" + cause;
    store.commit(
      { kind: "turn", ctx: { ...turnCtx, revision: current.order.revision } },
      batch(domain, key, key, next),
    );
  }

  /** 真实执行但无进展：只增加计数，不提前停泊。 */
  function recordIdle(turnCtx: G.TurnContext, current: G.OrderWrite, idle: number): void {
    if ((current.idleTurns ?? 0) === idle || !canUpdateIdle(current)) return;
    const next = edit(current);
    next.idleTurns = idle;
    const key = "idle/" + turnCtx.orderId + "/" + turnCtx.lease;
    store.commit(
      { kind: "turn", ctx: { ...turnCtx, revision: current.order.revision } },
      batch(domain, key, key, next),
    );
  }

  function settleBudget(
    callId: string | undefined,
    meter: TurnMeter,
    turnCtx: G.TurnContext,
    context: string,
  ): void {
    const ledger = workspace.modelCalls;
    if (callId === undefined || ledger === undefined) return;
    const turnDomain = { rootGraphId: turnCtx.actor.rootGraphId, branchId: turnCtx.actor.branchId };
    // 子单验收结算后仍到达的模型用量（迟到回执）：幂等改归属到直属父单再结算，
    // 绝不能让已验收子单出现负可用额/债务，也不能让同一回执结算两次。
    const settledOrder = store.snapshot().orders.get(turnCtx.orderId)?.order;
    const parentOrderId = settledOrder?.parent?.orderId;
    if (settledOrder !== undefined && parentOrderId !== undefined &&
        ["accepted", "cancelled", "superseded"].includes(settledOrder.status) &&
        ledger.record(callId)?.accountId === turnCtx.orderId &&
        ledger.reassign(callId, parentOrderId)) {
      workspace.onTurnEvent?.({
        domain: turnDomain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
        at: now(), type: "budget", state: "reattributed", callId,
        reason: `任务 ${turnCtx.orderId} 已结束，迟到模型用量归属到父任务 ${parentOrderId}`,
      });
    }
    // 延后且可证明没有进入模型会话：预留必须释放而不是记 unknown。
    // 若模型会话已创建但未拿到 usage，则保留 unknown 待核对，绝不自动清零。
    if (meter.deferred === true && meter.actualMicros === undefined && meter.usage === undefined &&
        meter.modelStarted !== true) {
      ledger.release(callId, meter.deferReason ?? "用户对话优先，未发起模型调用");
      workspace.onTurnEvent?.({
        domain: turnDomain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
        at: now(), type: "budget", state: "released", callId, reason: meter.deferReason ?? "deferred",
      });
      return;
    }
    // 只按本回合实际观测到的 usage 增量结算；provider 只给 token 时按调用记录费率换算。
    const actual = meter.actualMicros ?? (meter.usage !== undefined ? ledger.usageMicros(callId, meter.usage) : undefined);
    if (actual !== undefined) {
      const result = ledger.settle(callId, actual, meter.usage);
      workspace.onTurnEvent?.({
        domain: turnDomain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
        at: now(), type: "budget", state: "settled", callId, actualMicros: actual,
        ...(result.overrunMicros > 0 ? { reason: `实际用量超过预留 ${result.overrunMicros} 微美元（仅记录，不重复计费）` } : {}),
      });
      return;
    }
    ledger.markUnknown(callId, meter.cancelSource ?? context);
    workspace.onTurnEvent?.({
      domain: turnDomain, orderId: turnCtx.orderId, attempt: turnCtx.attempt, lease: turnCtx.lease, actor: turnCtx.actor,
      at: now(), type: "budget", state: "unknown", callId, reason: meter.cancelSource ?? context,
    });
  }

  /**
   * 启动失败落账：没有产生 run 的效果必须给出显式失败回执，步骤退回 ready。
   * 不写 blocked：这里没有任何工作产物可复核；让负责人修正依赖/图版本后直接重新 runStep。
   */
  function failRunStart(
    effect: Extract<G.Effect, { kind: "run" }>,
    current: G.OrderWrite,
    step: G.Step,
    reason: string,
  ): void {
    const next = edit(current);
    next.idleTurns = 0;
    const target = next.steps.find(item => item.id === step.id);
    if (!target) return;
    target.status = "ready";
    delete target.execution;
    delete target.graphRevision;
    refreshSteps(next);
    if (next.order.hold === "waiting") {
      delete next.order.hold;
      delete next.wait;
    }
    const id = "result/" + effect.effectId + "/start-failed";
    const c = batch(domain, id, id, next);
    c.results.push({ effectId: effect.effectId, state: "failed", reason });
    // 旧预算路径在 runStep 时已预留；没有产生 run 就必须释放，不能让失败效果留下永久预订。
    const snapshot = store.snapshot();
    const hold = snapshot.ledger.reservations.get(effect.effectId);
    if (hold?.remaining && hold.accountId === effect.request.orderId &&
        snapshot.ledger.accounts.has(effect.request.orderId)) {
      c.ledger.push({
        kind: "release",
        accountId: effect.request.orderId,
        reservationId: effect.effectId,
        micros: hold.remaining,
        sourceActionId: id,
        entryId: id + "/release-unstarted",
      });
    }
    // 回执必须进入收件箱：下一回合 inspectScope.messages 能看到失败原因，
    // 模型才能修正上游依赖或计划，而不是对着一个无 execution 的 running 步骤空转。
    c.outgoing.push({
      id: id + "/message",
      from: { ...domain, kind: "system", actionId: id },
      to: next.order.assignee,
      orderId: next.order.id,
      attempt: next.order.attempt,
      ...(next.order.parent
        ? { parentOrderId: next.order.parent.orderId, planStepId: next.order.parent.stepId }
        : {}),
      idempotencyKey: id + "/message",
      payload: {
        kind: "run",
        runId: effect.effectId,
        actionId: effect.effectId,
        error: reason,
      } as G.Mail["payload"],
    });
    store.commit({ kind: "system", causeId: id }, c);
  }

  async function reconcile(): Promise<string | undefined> {
    // 先让图效果按自己的锁与修订校验收口；期间系统回执允许写入。
    setRecovering(true);
    try {
      await effects.recover();
    } finally {
      setRecovering(false);
    }
    // 对账后再按最新图重建辖区；仍有绑定旧修订的未决效果时保持拒绝。
    assertOpen();
    // 快照一次：循环中每个效果可能提交回执并改变 store，不能边遍历边取新快照。
    let pendingRun: string | undefined;
    for (let pass = 0; pass < 3; pass += 1) {
    let enqueuedAutoRework = false;
    const registeredEffects = [...store.snapshot().effects.values()];
    for (const effect of registeredEffects) {
      const s = store.snapshot();
      if (effect.kind !== "run") continue;
      const prior = s.results.get(effect.effectId);
      // failed 结果进入人工恢复流程；unknown 结果保留核对标记，后续对账继续复查。
      if (prior && prior.state !== "unknown") {
        startFailures.delete(effect.effectId);
        unknownChecks.delete(effect.effectId);
        continue;
      }
      const req = effect.request;
      const current = s.orders.get(req.orderId)!;
      const step = current.steps.find(x => x.id === req.stepId);
      // 暂停/阻塞/预算冻结不是启动失败：保留效果，等负责人在可运行状态下继续对账。
      if (!step || current.order.attempt !== req.attempt || current.order.status !== "running" ||
          current.order.hold && current.order.hold !== "waiting") continue;
      // 已被负责人 rework 或新运行替换的旧未知效果不再回放，避免旧运行复活覆盖新步骤。
      if (prior?.state === "unknown" &&
          !(step.status === "blocked" ||
            (step.status === "running" && step.execution?.kind === "run" &&
             step.execution.actionId === effect.effectId))) continue;
      const isEphemeral = isEphemeralRunRequest(req);
      const status = isEphemeral && ephemeralRuns
        ? ephemeralRuns.lookup(req)
        : await runs.findByAction(domain, req.actionId);
      if (status.state === "running") {
        // 一个运行仍在进行不能阻塞同域其他已登记效果：记录待等待的运行后继续对账。
        unknownChecks.delete(effect.effectId);
        pendingRun ??= status.runId;
        continue;
      }
      if (status.state === "not_started" || status.state === "registered") {
        // 半成品登记（started=false）由 startManaged 清理后重试；曾无法确认的运行不自动重放。
        if (prior) continue;
        try {
          const ownedPaths = (req as { ownedPaths?: readonly string[] }).ownedPaths;
          const started = isEphemeral && ephemeralRuns
            ? await ephemeralRuns.start(req, current, step)
            : ownedPaths?.length
              ? await runWithPathSandboxWriteAllowlist(workspace.workspaceDir, ownedPaths, () => runs.startManaged(req))
              : await runs.startManaged(req);
          startFailures.delete(effect.effectId);
          pendingRun ??= started.runId;
          // 运行已真实登记：立即把 execution 写回步骤，视图不再呈现
          // “running 且无 execution”的不可判别状态（外部停滞检测也能据此核对真实运行）。
          const afterStart = store.snapshot();
          const startedOrder = afterStart.orders.get(req.orderId);
          const startedStep = startedOrder?.steps.find(item => item.id === req.stepId);
          if (startedOrder && startedStep && startedStep.status === "running" &&
              startedStep.execution === undefined) {
            const startedWrite = edit(startedOrder);
            const startedTarget = startedWrite.steps.find(item => item.id === req.stepId);
            if (startedTarget) {
              startedTarget.execution = {
                kind: "run", runId: started.runId, actionId: effect.effectId,
              };
              const startedId = "start/" + effect.effectId + "/" + started.runId;
              store.commit({ kind: "system", causeId: startedId },
                batch(domain, startedId, startedId, startedWrite));
            }
          }
        } catch (err) {
          // 同分支写锁被占用、图/权限暂不可用等瞬时原因：先保留效果，下一次对账继续启动；
          // 但连续失败到上限说明不是瞬时抖动（例如目标上游含未授权节点、图版本已前进），
          // 必须落明确失败回执。否则 runStep 已回 ok、步骤停在 running 且无 execution，
          // 外部停滞检测会把它当成在飞运行而永不判定停滞（A18 断点 1）。
          const reason = err instanceof Error ? err.message : String(err);
          const record = startFailures.get(effect.effectId);
          const count = (record?.count ?? 0) + 1;
          if (count < MAX_RUN_START_ATTEMPTS) {
            startFailures.set(effect.effectId, { count, reason });
            continue;
          }
          startFailures.delete(effect.effectId);
          const latest = store.snapshot().orders.get(req.orderId);
          const latestStep = latest?.steps.find(item => item.id === req.stepId);
          if (!latest || !latestStep || latest.order.attempt !== req.attempt ||
              latest.order.status !== "running" || latestStep.status !== "running" ||
              latestStep.execution !== undefined) continue;
          failRunStart(effect, latest, latestStep,
            `受管运行启动连续 ${count} 次失败：${reason}。步骤已退回 ready；` +
            "请检查目标节点的上游依赖、图版本与授权后重新 runStep，或调整计划。");
        }
        continue;
      }
      // 仍在等待下一次核对点时，不做无意义的重复写入。
      if (status.state !== "ended" && prior?.state === "unknown" &&
          current.wait?.untilMs !== undefined && current.wait.untilMs > now()) continue;
      const next = edit(current);
      const target = next.steps.find(x => x.id === step.id)!;
      // 回执动作编号按结果区分：unknown 之后允许被后续对账覆盖，且不能被旧回执去重。
      const id = status.state === "ended"
        ? "result/" + effect.effectId + "/ended/" + status.runId
        : "result/" + effect.effectId + "/unknown/" + current.order.revision;
      const c = batch(domain, id, id, next);
      next.idleTurns = 0;
      const entries = status.state === "ended"
        ? (() => {
            if (isEphemeral) {
              try {
                return archive.listEntries(graphId, branchId, req.target.nodeUid).filter((e) => e.runId === status.runId);
              } catch {
                return [];
              }
            }
            const memberEntries = queries.members(current.order.assignee)
              .filter((m) => !m.commanderId && !m.key.chamberPath.length)
              .flatMap((m) => archive.listEntries(graphId, branchId, m.key.nodeUid).filter((e) => e.runId === status.runId));
            if (memberEntries.some((e) => e.nodeUid === req.target.nodeUid)) return memberEntries;
            try {
              return [
                ...memberEntries,
                ...archive.listEntries(graphId, branchId, req.target.nodeUid).filter((e) => e.runId === status.runId),
              ];
            } catch {
              return memberEntries;
            }
          })()
        : [];
      const entry = entries.findLast(e => e.nodeUid === req.target.nodeUid);
      const budgeted = isBudgetedOrder(current.order) && s.ledger.accounts.has(req.orderId);
      const reserved = budgeted ? (s.ledger.reservations.get(effect.effectId)?.remaining ?? 0) : 0;
      const spent = Math.ceil(entries.reduce((n, e) => n + (e.cost?.estimatedUsd ?? 0), 0) * 1e6);
      let settled = false;
      let settlementShortfall = 0;
      if (!budgeted) {
        // 默认路径：运行结果只看产物完成状态，不做任何预留/结算/额度判定。
        settled = status.state === "ended" && entry?.status === "completed";
      } else if (status.state === "ended" && entry && Number.isSafeInteger(spent) && spent >= 0 && spent <= reserved) {
        // 预留可能已被更早的异常路径释放（例如未知运行被 rework 放弃）；此时只确认产物，
        // 不再向账本写入找不到预留的 settle/release 凭证。
        if (s.ledger.reservations.has(effect.effectId)) {
          for (const kind of ["settle", "release"] as const) {
            const micros = kind === "settle" ? spent : reserved - spent;
            if (micros > 0) {
              c.ledger.push({
                kind, accountId: req.orderId, reservationId: effect.effectId, entryId: id + "/" + kind,
                sourceActionId: effect.effectId, micros,
              });
            }
          }
        }
        settled = true;
      }
      if (budgeted && status.state === "ended" && entry && Number.isSafeInteger(spent) && spent > reserved) {
        // runStep 现在只做有界预留；真实支出超出预留时，补充结算差额而不是把
        // 已完成的运行判成失败。只有订单剩余可用额也不足时才进入人工恢复。
        const extra = spent - reserved;
        const balance = s.ledger.accounts.get(req.orderId);
        if (balance && balance.available >= extra) {
          const overrunReservation = id + "/overrun";
          c.ledger.push({
            kind: "reserve", entryId: overrunReservation, accountId: req.orderId,
            reservationId: overrunReservation, forOrderId: req.orderId, stepId: req.stepId, micros: extra,
          });
          if (reserved > 0) {
            c.ledger.push({
              kind: "settle", accountId: req.orderId, reservationId: effect.effectId,
              entryId: id + "/settle", sourceActionId: effect.effectId, micros: reserved,
            });
          }
          c.ledger.push({
            kind: "settle", accountId: req.orderId, reservationId: overrunReservation,
            entryId: overrunReservation + "/settle", sourceActionId: overrunReservation, micros: extra,
          });
          settled = true;
        } else {
          settlementShortfall = extra;
        }
      }
      if (budgeted && status.state === "ended" && !settled && reserved > 0) {
        // 失败运行没有可确认的支出：释放预留，允许负责人恢复后重试。
        c.ledger.push({
          kind: "release", accountId: req.orderId, reservationId: effect.effectId,
          entryId: id + "/release-unspent", sourceActionId: effect.effectId, micros: reserved,
        });
      }
      let suppressRunEndedMail = false;
      let autoVerifyInvalidate: { nodeUid: string; reason: string } | undefined;
      let autoVerifyEscalatedReason: string | undefined;
      if (status.state === "ended" && workspace.worktreePool?.getLease(status.runId)) {
        if (entry?.status === "completed") workspace.worktreePool.markCompleted(status.runId);
        const subtreeIds = collectSubtreeOrderIds(s, rootOrderIdFor(s.orders, req.orderId));
        await workspace.worktreePool.collectOrderDiffSummary(subtreeIds).catch(() => undefined);
      }
      if (status.state === "ended" && entry?.status === "completed" && settled) {
        const digest = sha256Hex(canonicalJson(entry.output));
        const verifyOutcome = await runAutoVerifyForCompletedStep({ ctx, effect, current, step, runId: status.runId, entry });
        const applied = applyAutoVerifyOutcome({ ctx, outcome: verifyOutcome, effect, next, target, c, runId: status.runId, digest, id });
        if (applied.handled) {
          suppressRunEndedMail = applied.suppressRunEndedMail;
          if (verifyOutcome.action === "rework") {
            enqueuedAutoRework = true;
            if (applied.invalidateNodeUid && applied.invalidateReason) {
              autoVerifyInvalidate = { nodeUid: applied.invalidateNodeUid, reason: applied.invalidateReason };
            }
          } else if (verifyOutcome.action === "escalate") {
            autoVerifyEscalatedReason = verifyOutcome.reason;
          }
        } else {
          target.execution = { kind: "run", runId: status.runId, actionId: effect.effectId };
          target.status = "review";
          c.results.push({ effectId: effect.effectId, state: "committed", ref: status.runId, digest });
          if (next.order.hold === "waiting") {
            delete next.order.hold;
            delete next.wait;
          }
        }
      } else {
        // 失败与中断都保留可恢复信息：步骤记录来源运行，负责人可 resume 后 rework。
        const runId = status.state === "ended" ? status.runId : actionRunId(domain, req.actionId);
        target.status = "blocked";
        target.execution = { kind: "run", runId, actionId: effect.effectId };
        if (status.state === "ended") {
          // 失败运行只阻断步骤，不冻结订单：负责人必须仍能被唤醒，
          // 通过 reviewStep 填写原因重做或上报，否则订单会永久卡在 blocked。
          if (next.order.hold === "waiting" || next.order.hold === undefined) {
            delete next.order.hold;
            delete next.wait;
          }
          c.results.push({
            effectId: effect.effectId, state: "failed",
            reason: settlementShortfall > 0
              ? `运行 ${status.runId} 实际支出超出预留且剩余额度不足（差 ${settlementShortfall} 微美元），请申请预算后恢复并重做该步骤`
              : `运行 ${status.runId} 在节点 ${req.target.nodeUid} 未产生可确认的完成记录，请核对后恢复任务并重做该步骤`,
          });
        } else {
          // 中断/无法确认：有限次核对仍无终态后按失败收口，释放预留并通知负责人，
          // 避免未知运行把步骤、预留言永久的“待核对”悬挂。
          const unknownAttempts = (unknownChecks.get(effect.effectId) ?? 0) + 1;
          if (unknownAttempts >= MAX_UNKNOWN_RUN_CHECKS) {
            unknownChecks.delete(effect.effectId);
            if (budgeted && reserved > 0) {
              c.ledger.push({
                kind: "release", accountId: req.orderId, reservationId: effect.effectId,
                entryId: id + "/release-unknown", sourceActionId: effect.effectId, micros: reserved,
              });
            }
            if (next.order.hold === "waiting" || next.order.hold === undefined) {
              delete next.order.hold;
              delete next.wait;
            }
            const reason = `运行 ${runId}（动作 ${effect.effectId}）在节点 ${req.target.nodeUid} 连续 ${unknownAttempts} 次核对仍无法确认终态` +
              `（${status.state === "unknown" ? status.reason : "运行已结束但缺少完成记录"}），已释放预留并阻断步骤；` +
              "请先用 reviewStep 填写原因重做该步骤，再重新 runStep 或调整计划";
            c.results.push({ effectId: effect.effectId, state: "failed", reason });
            c.outgoing.push({
              id: id + "/unknown-failed",
              from: { ...domain, kind: "system", actionId: id },
              to: next.order.assignee,
              orderId: next.order.id,
              attempt: next.order.attempt,
              ...(next.order.parent
                ? { parentOrderId: next.order.parent.orderId, planStepId: next.order.parent.stepId }
                : {}),
              idempotencyKey: id + "/unknown-failed",
              payload: {
                kind: "run", runId, actionId: effect.effectId, error: reason,
              } as G.Mail["payload"],
            });
          } else {
            unknownChecks.set(effect.effectId, unknownAttempts);
            next.order.hold = "waiting";
            next.wait = { stepIds: [], untilMs: now() + 15_000 };
            if (prior?.state !== "unknown") {
              c.results.push({
                effectId: effect.effectId, state: "unknown",
                reason: `运行 ${effect.effectId} 在节点 ${req.target.nodeUid} 的状态无法确认（${status.state === "unknown" ? status.reason : "运行已结束但缺少完成记录"}），已保留核对标记，请核对后恢复或重做`,
              });
            }
          }
        }
      }
      if (status.state === "ended" && !suppressRunEndedMail) {
        // 运行完成消息：下一回合的 inspectScope 能直接读到 runId 与归档产物摘要，
        // 复核不再依赖模型记忆或哈希推算；摘要只带状态/digest/路径/前若干行。
        const artifact = entry ? queries.summarizeEntry(req.target.nodeUid, entry) : undefined;
        c.outgoing.push({
          id: id + "/run-ended",
          from: { ...domain, kind: "system", actionId: id },
          to: next.order.assignee,
          orderId: next.order.id,
          attempt: next.order.attempt,
          ...(next.order.parent
            ? { parentOrderId: next.order.parent.orderId, planStepId: next.order.parent.stepId }
            : {}),
          runId: status.runId,
          idempotencyKey: id + "/run-ended",
          payload: {
            kind: "run",
            runId: status.runId,
            actionId: effect.effectId,
            ...(artifact ? { artifacts: [artifact] } : {}),
            ...(autoVerifyEscalatedReason ? { error: `Auto-verify escalation: ${autoVerifyEscalatedReason}` } : {}),
          } as G.Mail["payload"],
        });
      }
      store.commit({ kind: "system", causeId: id }, c);
      if (autoVerifyInvalidate) {
        await archive.invalidateSlot(graphId, branchId, autoVerifyInvalidate.nodeUid, {
          reason: autoVerifyInvalidate.reason,
        }).catch(() => undefined);
      }
    }
    if (!enqueuedAutoRework) break;
    }
    return pendingRun;
  }

  return {
    progressStats,
    parkTurn,
    canUpdateIdle,
    parkChildWait,
    resetIdle,
    recordIdle,
    settleBudget,
    reconcile,
  };
}
