import {
  canonicalDeepEqual,
  canonicalJson,
  sha256Hex,
  type GraphOp,
  type GraphTopologyDef,
  type Governance as G,
} from "@calcite/contract";
import { edit } from "./order.ts";
import { previewRefFor } from "./preview.ts";
import { completeRequest } from "./requests.ts";
import { batch, type Projection, type Store } from "./store.ts";

// 图效果通道：把 store 里已提交的 `kind:"graph"` 意图兑换成 GraphEditor 提交与回执。
// 全部通过依赖注入装配（daemon 单例、真实编辑器与 G12 的锁内复核都由调用方接线），
// 因此本文件不 import bootstrap / 单例，也不在事务内等待任何锁。

export type EffectCode = "conflict" | "validation" | "unauthorized" | "stale_preview" | "ambiguous";

export type CommittedApply = {
  state: "committed";
  /** 提交回执引用，例如 `graph:<graphId>@v<version>.<minorSeq>`。 */
  ref: string;
  /** 提交后拓扑内容摘要。 */
  digest: string;
  revision?: G.Revision;
};

export type ApplyOutcome = CommittedApply | { state: "failed" | "unknown"; reason: string; code?: EffectCode };

/**
 * 真实提交适配器。
 * - `verify` 必须在 GraphEditor 的图写锁内、版本检查之后调用，用锁内复读的拓扑重新派生/授权；
 *   主控集成时把它接到 G12 的锁内复核点。
 * - `ops` 是锁外 authorize 的产物；适配器可直接使用，也可在锁内复核后重新生成。
 */
export type ApplyChecked = (
  batch: G.ScopeBatch,
  verify: (graph: GraphTopologyDef) => void,
  ops: readonly GraphOp[],
) => Promise<ApplyOutcome>;

export interface EffectsGraphPort {
  /** 读取根图当前拓扑（锁外预检）。 */
  load(): GraphTopologyDef | undefined;
  /** 当前修订（version/minorSeq/hash/authorityHash）。 */
  revision(): G.Revision;
  /**
   * 图内核幂等记录（GraphPackageStore.readIdempotency）。
   * 崩溃后“图已前进、治理侧无回执”时用它区分“已提交”与“无法确认”。
   */
  idem?(actionId: string): { version: number; minorSeq?: number; hash?: string } | undefined;
}

export interface EffectsDeps {
  domain: G.Domain;
  store: Store;
  graph: EffectsGraphPort;
  derive: G.ScopeKernel["derive"];
  authorize: G.ScopeKernel["authorize"];
  applyChecked: ApplyChecked;
  /** 成功落图或确认无法判断后刷新辖区（host 的 pinned/index）。 */
  rebase(revision: G.Revision): void;
  now?: () => number;
}

/** 提交回执的稳定引用格式；锁内适配器与幂等重放共用。 */
export function graphRef(domain: G.Domain, revision: Pick<G.Revision, "version" | "minorSeq">): string {
  return `graph:${domain.rootGraphId}@v${revision.version}.${revision.minorSeq}`;
}

function failureCode(value: unknown): EffectCode | undefined {
  return value === "conflict" || value === "validation" || value === "unauthorized" ||
    value === "stale_preview" || value === "ambiguous" ? value : undefined;
}

function errorCode(err: unknown): EffectCode | undefined {
  return failureCode((err as { code?: unknown } | undefined)?.code);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function coded(code: EffectCode, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function revisionComplete(value: unknown): value is G.Revision {
  if (value === null || typeof value !== "object") return false;
  const revision = value as Record<string, unknown>;
  return Number.isSafeInteger(revision.version) && (revision.version as number) >= 0 &&
    Number.isSafeInteger(revision.minorSeq) && (revision.minorSeq as number) >= 0 &&
    typeof revision.hash === "string" && revision.hash.trim().length > 0 &&
    typeof revision.authorityHash === "string" && revision.authorityHash.trim().length > 0;
}

function rootOf(state: Projection, orderId: string): string {
  const seen = new Set<string>();
  let cursor = state.orders.get(orderId)?.order;
  while (cursor?.parent && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    const parent = state.orders.get(cursor.parent.orderId)?.order;
    if (!parent) break;
    cursor = parent;
  }
  return cursor?.id ?? orderId;
}

function contextOf(domain: G.Domain, write: G.OrderWrite, effect: G.Effect): G.TurnContext {
  const { order } = write;
  if (order.assignee.rootGraphId !== domain.rootGraphId || order.assignee.branchId !== domain.branchId) {
    throw new Error("图提交的发起者不属于当前分支");
  }
  // 租约不跨进程持久化；authorize 只使用受信 actor / order / attempt。
  return { actor: order.assignee, orderId: order.id, attempt: effect.attempt, lease: 0, revision: order.revision };
}

/** 授权产物的规范摘要；预演、opsDigest 与锁内复核必须共用这一算法。 */
export function authorizedOpsDigest(ops: readonly GraphOp[]): string {
  return sha256Hex(canonicalJson(ops));
}

export function openEffects(deps: EffectsDeps) {
  const { domain, store, graph } = deps;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  function assertOpen(): void {
    if (closed) throw new Error("图效果通道已关闭，请重新打开工作区");
  }

  function safeRevision(): G.Revision | undefined {
    try {
      return graph.revision();
    } catch {
      return undefined;
    }
  }

  function rebaseTo(revision: G.Revision | undefined): void {
    if (revision === undefined) return;
    deps.rebase(revision);
  }

  /** 回执与排序记录走同一条治理事务：先 bump 所属任务修订，再写结果。 */
  function persist(result: G.EffectResult, revision?: G.Revision): G.EffectResult {
    const state = store.snapshot();
    const effect = state.effects.get(result.effectId);
    if (!effect || effect.kind !== "graph") return structuredClone(result);
    const prior = state.results.get(effect.effectId);
    if (prior) return structuredClone(prior);
    const current = state.orders.get(effect.orderId);
    if (!current) return structuredClone(result);
    const next = edit(current);
    next.idleTurns = 0;
    if (result.state === "committed" && revision !== undefined) {
      // 图提交后把实际 revision 写回尚未执行的步骤；已验收/已派发步骤保留原基线。
      for (const step of next.steps) {
        if (step.status !== "accepted" && step.status !== "void" && !step.execution) {
          step.graphRevision = revision;
        }
      }
    }
    const actionId = "result/" + effect.effectId;
    const change = batch(domain, actionId, sha256Hex(canonicalJson(result)), next);
    change.results.push(structuredClone(result));
    // 提案落图/失败后回填申请状态，并唤醒申请者继续推进。
    const previewRef = previewRefFor(effect.batch);
    const request = [...state.requests.values()].find(item =>
      item.input.kind === "graph" && item.input.previewRef === previewRef &&
      item.orderId === effect.orderId && item.state === "approved");
    if (request && result.state !== "unknown") {
      const outcome = result.state === "committed"
        ? { state: "applied" as const, ...(result.ref ? { ref: result.ref } : {}) }
        : { state: "failed" as const, reason: result.reason };
      const completion = completeRequest(request, outcome);
      change.requests.push(...completion.requests);
      change.outgoing.push({
        id: actionId + "/message",
        from: { ...domain, kind: "system", actionId },
        to: current.order.assignee, orderId: current.order.id, attempt: current.order.attempt,
        parentOrderId: current.order.parent?.orderId, planStepId: current.order.parent?.stepId,
        idempotencyKey: actionId + "/message", payload: completion.request,
      });
    }
    store.commit({ kind: "system", causeId: actionId }, change);
    return structuredClone(store.snapshot().results.get(result.effectId) ?? result);
  }

  function fail(effectId: string, state: "failed" | "unknown", reason: string, code: EffectCode): G.EffectResult {
    return persist({ effectId, state, reason, code });
  }

  function replay(effectId: string, record: { version: number; minorSeq?: number; hash?: string },
      current: G.Revision): Extract<G.EffectResult, { state: "committed" }> {
    const revision: G.Revision = {
      version: record.version,
      minorSeq: record.minorSeq ?? current.minorSeq,
      hash: record.hash ?? current.hash,
      authorityHash: current.authorityHash,
    };
    return { effectId, state: "committed", ref: graphRef(domain, revision), digest: revision.hash, revision };
  }

  async function processGraphEffect(raw: G.Effect): Promise<G.EffectResult> {
    assertOpen();
    if (raw.kind !== "graph") throw new Error("仅组织图提交可进入图效果通道");
    const initial = store.snapshot();
    const stored = initial.effects.get(raw.effectId);
    if (!stored || stored.kind !== "graph") throw new Error(`图效果 ${raw.effectId} 不存在`);
    if (sha256Hex(canonicalJson(raw)) !== sha256Hex(canonicalJson(stored))) {
      throw new Error("同一动作编号的图提交内容不一致，请重新预演");
    }
    const done = initial.results.get(stored.effectId);
    if (done) return structuredClone(done);

    const effect = stored;
    const write = initial.orders.get(effect.orderId);
    const order = write?.order;
    if (!write || !order) return fail(effect.effectId, "failed", "图提交引用的任务不存在", "validation");
    const scopeBatch = effect.batch;
    if (scopeBatch === null || typeof scopeBatch !== "object") {
      return fail(effect.effectId, "failed", "图提交缺少组织批次", "validation");
    }
    if (typeof scopeBatch.actionId !== "string" || !scopeBatch.actionId.trim() ||
        scopeBatch.actionId !== effect.effectId) {
      return fail(effect.effectId, "failed", "图提交动作编号与效果键不一致", "validation");
    }
    if (!revisionComplete(scopeBatch.expected)) {
      return fail(effect.effectId, "failed", "图提交缺少完整的预演基线", "validation");
    }
    if (!Array.isArray(scopeBatch.intents) || scopeBatch.intents.length === 0) {
      return fail(effect.effectId, "failed", "组织批次没有任何变更意图", "validation");
    }
    if (order.attempt !== effect.attempt) {
      return fail(effect.effectId, "failed", "任务尝试已变化，原组织批次作废", "conflict");
    }
    if (order.status !== "running" || order.hold) {
      return fail(effect.effectId, "failed", "任务已不在运行状态，原组织批次不再适用", "conflict");
    }
    if (order.policyRevision !== scopeBatch.policyRevision) {
      return fail(effect.effectId, "failed", "任务策略版本已变化，请重新预演", "stale_preview");
    }
    let ctx: G.TurnContext;
    try {
      ctx = contextOf(domain, write, effect);
    } catch (err) {
      return fail(effect.effectId, "failed", messageOf(err), "validation");
    }

    let current: G.Revision | undefined;
    try {
      current = graph.revision();
    } catch (err) {
      return fail(effect.effectId, "unknown", "无法读取当前图修订：" + messageOf(err), "ambiguous");
    }
    if (!canonicalDeepEqual(current, scopeBatch.expected)) {
      // 图已前进：只有图内核幂等记录能证明本动作确实落过图；否则不得推断“没写过”。
      const record = graph.idem?.(scopeBatch.actionId);
      if (record) {
        const replayed = replay(effect.effectId, record, current);
        const result = persist(replayed, replayed.revision);
        rebaseTo(safeRevision());
        return result;
      }
      const result = fail(effect.effectId, "unknown",
        "图修订已前进但缺少该动作的幂等记录，无法确认原提交是否落图，请人工核对", "ambiguous");
      rebaseTo(safeRevision());
      return result;
    }

    const topology = graph.load();
    if (!topology || topology.id !== domain.rootGraphId || topology.version !== scopeBatch.expected.version ||
        sha256Hex(JSON.stringify(topology)) !== scopeBatch.expected.hash) {
      return fail(effect.effectId, "unknown",
        "锁外复读的图与预演基线不一致，请人工核对是否已有提交", "ambiguous");
    }

    let index: G.ScopeIndex;
    try {
      index = deps.derive(domain, topology, scopeBatch.expected);
    } catch (err) {
      return fail(effect.effectId, "failed", "辖区派生失败：" + messageOf(err), "validation");
    }
    let ops: readonly GraphOp[];
    try {
      ops = deps.authorize(ctx, index, scopeBatch);
    } catch (err) {
      return fail(effect.effectId, "failed", "组织提交未获授权：" + messageOf(err), "unauthorized");
    }
    if (!ops.length) return fail(effect.effectId, "failed", "组织批次没有产生任何图操作", "validation");
    if (scopeBatch.opsDigest !== undefined && scopeBatch.opsDigest !== authorizedOpsDigest(ops)) {
      return fail(effect.effectId, "failed", "锁外复核的图操作与预演摘要不一致，请重新预演", "stale_preview");
    }

    // 锁内复核：真实适配器在 GraphEditor 写锁内、版本检查之后调用，用锁内拓扑重新派生并授权。
    function verify(locked: GraphTopologyDef): void {
      // 锁外检查与真正落图之间可能被用户暂停/停止/返工或策略变更；锁内必须复读任务状态。
      const live = store.snapshot().orders.get(effect.orderId)?.order;
      if (!live) throw coded("validation", "图提交引用的任务已不存在");
      if (live.attempt !== effect.attempt) {
        throw coded("conflict", "任务尝试在提交期间已变化，原组织批次作废");
      }
      if (live.status !== "running" || live.hold) {
        throw coded("conflict", "任务在提交期间已暂停或结束，原组织批次不再适用");
      }
      if (live.policyRevision !== scopeBatch.policyRevision) {
        throw coded("stale_preview", "任务策略版本在提交期间已变化，请重新预演");
      }
      if (locked.id !== domain.rootGraphId || locked.version !== scopeBatch.expected.version ||
          sha256Hex(JSON.stringify(locked)) !== scopeBatch.expected.hash) {
        throw coded("stale_preview", "图版本在提交锁内已变化，请重新预演");
      }
      const latest = deps.derive(domain, locked, scopeBatch.expected);
      const checked = deps.authorize(ctx, latest, scopeBatch);
      if (!checked.length) throw coded("validation", "组织批次没有产生任何图操作");
      if (scopeBatch.opsDigest !== undefined && authorizedOpsDigest(checked) !== scopeBatch.opsDigest) {
        throw coded("stale_preview", "锁内复核的图操作与预演摘要不一致");
      }
    }

    let outcome: ApplyOutcome;
    try {
      outcome = await deps.applyChecked(structuredClone(scopeBatch), verify, [...ops]);
    } catch (err) {
      const code = errorCode(err);
      outcome = code && code !== "ambiguous"
        ? { state: "failed", reason: messageOf(err), code }
        : { state: "unknown", reason: "图提交结果无法确认：" + messageOf(err), code: "ambiguous" };
    }

    if (outcome.state === "committed") {
      const revision = outcome.revision ?? safeRevision();
      const result = persist({
        effectId: effect.effectId,
        state: "committed",
        ref: outcome.ref,
        digest: outcome.digest,
        ...(revision !== undefined ? { revision } : {}),
      }, revision);
      if (revision !== undefined) rebaseTo(revision);
      return result;
    }
    const result = persist({
      effectId: effect.effectId,
      state: outcome.state,
      reason: outcome.reason,
      ...(outcome.code !== undefined ? { code: outcome.code } : {}),
    });
    // 无法确认时图可能已被本动作推进；刷新辖区以便继续手工核对，但绝不自动重试。
    if (outcome.state === "unknown") rebaseTo(safeRevision());
    return result;
  }

  /** 扫描所有无回执的图效果，按根任务分组、组内按登记顺序串行处理。 */
  async function pump(): Promise<void> {
    assertOpen();
    const state = store.snapshot();
    const pending = [...state.effects.values()]
      .filter((effect): effect is Extract<G.Effect, { kind: "graph" }> =>
        effect.kind === "graph" && !state.results.has(effect.effectId))
      .map((effect, sequence) => ({ effect, sequence, root: rootOf(state, effect.orderId) }))
      .sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : a.sequence - b.sequence));
    for (const { effect } of pending) {
      try {
        await processGraphEffect(effect);
      } catch {
        // 单条失败保留待核对，不在调度事务内抛出，也不自动重试。
      }
    }
  }

  function enqueue(): Promise<void> {
    const run = queue.then(pump, pump);
    queue = run.catch(() => undefined);
    return run;
  }

  return {
    processGraphEffect,
    /** 只入队，立即返回；外部处理器在事务结束后等待 recover/drain。 */
    kick(): void {
      if (closed) return;
      void enqueue().catch(() => undefined);
    },
    async recover(): Promise<void> {
      assertOpen();
      await enqueue();
    },
    /** 等待已入队的工作（测试与关闭流程使用）。 */
    async drain(): Promise<void> {
      await queue;
    },
    close(): void {
      closed = true;
    },
  };
}
export type Effects = ReturnType<typeof openEffects>;