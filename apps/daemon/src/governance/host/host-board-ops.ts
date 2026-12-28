/**
 * Shared Mission Board posting & generalized order amendment operations
 * extracted from `host-mutations.ts`, wired with automatic `constraints.md`
 * recording in the Mission Knowledge Rack.
 */
import {
  canonicalDeepEqual,
  canonicalJson,
  sha256Hex,
  type Governance as G,
} from "@calcite/contract";
import {
  MAX_BOARD_BODY_CHARS,
  resolveMentionTargetOrderIds,
  validateBoardPostInput,
  type BoardMessage,
} from "../board.ts";
import { appendMissionConstraint, rootOrderIdFor } from "../mission-vault.ts";
import { edit } from "../order.ts";
import type { PeerMail } from "../scheduler.ts";
import { batch, type ChangeWithTakeovers, type OrderAmendmentRecord } from "../store.ts";
import type {
  AmendOrderInput,
  AmendOrderResult,
  HostRuntimeContext,
  PostBoardMessageInput,
  PostBoardMessageResult,
} from "./host-types.ts";

const TERMINAL_ORDER_STATUSES: ReadonlySet<string> = new Set([
  "accepted",
  "cancelled",
  "superseded",
  "completed",
  "failed",
  "stopped",
]);

export function createHostBoardOps(ctx: HostRuntimeContext) {
  const { domain, store, now, assertOpen, workspace } = ctx;

  function recordConstraintSafe(input: {
    rootOrderId: string;
    sourceLabel: string;
    text: string;
    entryId: string;
  }): void {
    const vault = workspace.vault;
    if (!vault) return;
    try {
      const rootOrder = store.snapshot().orders.get(input.rootOrderId)?.order;
      appendMissionConstraint(vault, {
        rootOrderId: input.rootOrderId,
        graphId: domain.rootGraphId,
        branchId: domain.branchId,
        ...(rootOrder ? { order: rootOrder } : {}),
        sourceLabel: input.sourceLabel,
        text: input.text,
        entryId: input.entryId,
        nowMs: now(),
      });
    } catch {
      /* Vault append failure never rolls back a committed governance transaction */
    }
  }

  /**
   * SW-3：向共享任务看板发布持久化消息：
   * - 校验输入并写入 commits.jsonl（op = "board_post"）；
   * - 解析 `@mention` 指向的活跃订单，直接投递点对点唤醒信封至其收件箱（免经 LCA 中转）；
   * - `@all` 或 `kind === "steer"` 自动追加带时间戳的权威条目到 `missions/<rootOrderId>/constraints.md`；
   * - 触发 `onGovernanceChanged` 事件通知（含 `wokenOrderIds`）。
   */
  function postBoardMessage(input: PostBoardMessageInput): PostBoardMessageResult {
    assertOpen();
    if (
      (input.rootGraphId !== undefined && input.rootGraphId !== domain.rootGraphId) ||
      (input.branchId !== undefined && input.branchId !== domain.branchId)
    ) {
      throw new Error("看板消息所属域与当前治理会话不匹配");
    }
    const validated = validateBoardPostInput(
      {
        body: input.body,
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.orderId !== undefined ? { orderId: input.orderId } : {}),
        ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
        ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
      },
      input.from,
    );
    const s = store.snapshot();
    if (validated.orderId !== undefined && !s.orders.has(validated.orderId)) {
      throw new Error(`找不到目标任务：${validated.orderId}`);
    }
    const idempKey = input.idempotencyKey?.trim();
    const requestHash = sha256Hex(canonicalJson([
      "board_post",
      validated.orderId ?? null,
      validated.kind,
      validated.body,
      validated.mentions,
      validated.attachments ?? [],
      validated.from,
    ]));
    const boardSeq = (s.boardMessages?.at(-1)?.seq ?? 0) + 1;
    const at = now();
    const msgId = idempKey
      ? "bm_" + sha256Hex(canonicalJson([domain, idempKey])).slice(0, 20)
      : `bm_${String(boardSeq).padStart(6, "0")}_${sha256Hex(canonicalJson([domain, boardSeq, at, validated.from, validated.body])).slice(0, 12)}`;
    const actionId = idempKey ? `board_post/${idempKey}` : `board_post/${msgId}`;
    const commitActor: G.CommitActor =
      validated.from.kind === "user"
        ? { kind: "user", sessionRef: validated.from.id }
        : { kind: "system", causeId: actionId };

    if (idempKey) {
      const priorReceipt = store.lookup(commitActor, actionId);
      if (priorReceipt) {
        const primaryOrderId = validated.orderId ?? "__board__";
        const replayCheck: ChangeWithTakeovers = {
          rootGraphId: domain.rootGraphId,
          branchId: domain.branchId,
          actionId,
          requestHash,
          primaryOrderId,
          writes: [],
          ledger: [],
          reports: [],
          rulings: [],
          requests: [],
          resolutions: [],
          policies: [],
          previews: [],
          consumedIds: [],
          outgoing: [],
          effects: [],
          results: [],
          auditRef: actionId,
          receipt: priorReceipt,
          op: "board_post",
        };
        const checkedReceipt = store.commit(commitActor, replayCheck);
        const existingMsg = (s.boardMessages ?? []).find((m) => m.id === checkedReceipt.ref);
        if (existingMsg) {
          return { message: structuredClone(existingMsg), wokenOrderIds: [], seq: s.receipts.size };
        }
      }
    }

    const message: BoardMessage = {
      id: msgId,
      seq: boardSeq,
      at,
      from: validated.from,
      mentions: validated.mentions,
      ...(validated.orderId !== undefined ? { orderId: validated.orderId } : {}),
      kind: validated.kind,
      body: validated.body,
      ...(validated.attachments?.length ? { attachments: validated.attachments } : {}),
    };

    const allMembers = [...ctx.getIndex().byAddress.values()];
    const excludeSelfOrderId = message.from.kind === "user" ? undefined : message.orderId;
    const matchedOrderIds = resolveMentionTargetOrderIds(
      message.mentions,
      s.orders,
      excludeSelfOrderId,
      allMembers,
    );
    const senderOrder = message.orderId ? s.orders.get(message.orderId)?.order : undefined;
    const mailFrom: G.Mail["from"] =
      senderOrder && (message.from.kind === "commander" || message.from.kind === "coordinator")
        ? senderOrder.assignee
        : { ...domain, kind: "system", actionId };

    const wokenOrderIds: string[] = [];
    const outgoing: PeerMail[] = [];
    for (const targetOrderId of matchedOrderIds) {
      const target = s.orders.get(targetOrderId)?.order;
      if (!target || !["issued", "running"].includes(target.status)) continue;
      if (target.hold && target.hold !== "waiting") continue;
      wokenOrderIds.push(targetOrderId);
      const envelopeId = `${actionId}/wake/${targetOrderId}`;
      outgoing.push({
        id: envelopeId,
        from: mailFrom,
        to: target.assignee,
        orderId: target.id,
        attempt: target.attempt,
        targetOrderId: target.id,
        boardMessageId: message.id,
        idempotencyKey: envelopeId,
        payload: {
          kind: "requirement",
          id: `board_${message.id}`,
          text: `[Board @${message.from.label} (${message.kind})]: ${message.body}`,
        },
      });
    }

    const primaryOrderId = message.orderId ?? "__board__";
    const primaryRev = message.orderId ? (s.orders.get(message.orderId)?.order.revision ?? 0) : 0;
    const change: ChangeWithTakeovers = {
      rootGraphId: domain.rootGraphId,
      branchId: domain.branchId,
      actionId,
      requestHash,
      primaryOrderId,
      writes: [],
      ledger: [],
      reports: [],
      rulings: [],
      requests: [],
      resolutions: [],
      policies: [],
      previews: [],
      consumedIds: [],
      outgoing,
      effects: [],
      results: [],
      auditRef: actionId,
      receipt: {
        actionId,
        orderId: primaryOrderId,
        revision: primaryRev,
        outcome: "applied",
        ref: message.id,
      },
      op: "board_post",
      boardMessage: message,
    };

    store.commit(commitActor, change);

    // Auto-append `@all` or `steer` board messages to authoritative `missions/<rootOrderId>/constraints.md`.
    const isConstraintBroadcast =
      message.kind === "steer" ||
      message.mentions.some((m) => m.toLowerCase() === "all");
    if (isConstraintBroadcast && workspace.vault) {
      const targetRoots = new Set<string>();
      if (message.orderId) {
        targetRoots.add(rootOrderIdFor(s.orders, message.orderId));
      }
      if (message.mentions.some((m) => m.toLowerCase() === "all") || targetRoots.size === 0) {
        for (const write of s.orders.values()) {
          if (!write.order.parent && !TERMINAL_ORDER_STATUSES.has(write.order.status)) {
            targetRoots.add(write.order.id);
          }
        }
      }
      const sourceLabel = `board:${message.kind} / ${message.from.label}`;
      for (const rootId of targetRoots) {
        recordConstraintSafe({
          rootOrderId: rootId,
          sourceLabel,
          text: message.body,
          entryId: `board:${message.id}`,
        });
      }
    }

    const seq = store.snapshot().receipts.size;
    try {
      workspace.onGovernanceChanged?.({
        rootGraphId: domain.rootGraphId,
        branchId: domain.branchId,
        seq,
        orderId: primaryOrderId,
        revision: primaryRev,
        boardMessageId: message.id,
        wokenOrderIds: [...wokenOrderIds],
      });
    } catch {
      /* 通知失败不撤回已持久化事务 */
    }
    return { message: structuredClone(message), wokenOrderIds, seq };
  }

  /**
   * SW-3：泛化订单主动指引补充（支持根任务及任意活跃子任务，无需 takeover 或等待上报）。
   * 自动追加带时间戳的权威条目到 `missions/<rootOrderId>/constraints.md`。
   */
  function amendOrder(input: AmendOrderInput): AmendOrderResult {
    assertOpen();
    if (
      (input.rootGraphId !== undefined && input.rootGraphId !== domain.rootGraphId) ||
      (input.branchId !== undefined && input.branchId !== domain.branchId)
    ) {
      throw new Error("任务指引所属域与当前治理会话不匹配");
    }
    const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
    if (!orderId) throw new Error("请指定有效的目标任务编号");
    const trimmedNote = typeof input.note === "string" ? input.note.trim() : "";
    if (!trimmedNote) throw new Error("补充指引 note 不能为空");
    if (trimmedNote.length > MAX_BOARD_BODY_CHARS) {
      throw new Error(`补充指引长度不能超过 ${MAX_BOARD_BODY_CHARS} 字符`);
    }

    const s = store.snapshot();
    const target = s.orders.get(orderId);
    if (!target) throw new Error(`找不到目标任务：${orderId}`);

    const idempKey = input.idempotencyKey?.trim();
    const at = now();
    const actionId = idempKey
      ? `amend_order/${idempKey}`
      : `amend_order/${orderId}/${target.order.revision + 1}/${sha256Hex(canonicalJson([orderId, target.order.revision, at, trimmedNote])).slice(0, 12)}`;
    const requestHash = sha256Hex(canonicalJson([
      "order_amend",
      orderId,
      input.expectedRevision ?? null,
      trimmedNote,
    ]));

    let commitActor: G.CommitActor;
    let by: OrderAmendmentRecord["by"];
    let mailFrom: G.Mail["from"];

    if (input.actor.kind === "user") {
      const sessionRef = input.actor.sessionRef?.trim();
      if (!sessionRef) throw new Error("缺少有效的用户会话身份");
      commitActor = { kind: "user", sessionRef };
      by = { kind: "user", id: sessionRef };
      mailFrom = { ...domain, kind: "system", actionId };
    } else {
      const endpoint: G.Endpoint = input.actor.kind === "turn" ? input.actor.ctx.actor : input.actor;
      const callerOrderId = input.actor.kind === "turn" ? input.actor.ctx.orderId : undefined;
      if (endpoint.rootGraphId !== domain.rootGraphId || endpoint.branchId !== domain.branchId) {
        throw new Error("无权向其他分支的任务追加主动指引");
      }
      let matchedAncestor: G.Order | undefined;
      if (endpoint.kind === "commander") {
        const seen = new Set<string>([orderId]);
        let cursorId = target.order.parent?.orderId;
        while (cursorId !== undefined && !seen.has(cursorId)) {
          seen.add(cursorId);
          const anc = s.orders.get(cursorId)?.order;
          if (!anc) break;
          if (
            !["accepted", "cancelled", "superseded"].includes(anc.status) &&
            canonicalDeepEqual(anc.assignee, endpoint) &&
            (callerOrderId === undefined || anc.id === callerOrderId)
          ) {
            matchedAncestor = anc;
            break;
          }
          cursorId = anc.parent?.orderId;
        }
      } else {
        const seen = new Set<string>();
        let cursorId: string | undefined = orderId;
        while (cursorId !== undefined && !seen.has(cursorId)) {
          seen.add(cursorId);
          const cur: G.Order | undefined = s.orders.get(cursorId)?.order;
          if (!cur) break;
          if (
            !["accepted", "cancelled", "superseded"].includes(cur.status) &&
            (canonicalDeepEqual(cur.assignee, endpoint) || canonicalDeepEqual(cur.issuer, endpoint)) &&
            (callerOrderId === undefined || cur.id === callerOrderId)
          ) {
            matchedAncestor = cur;
            break;
          }
          cursorId = cur.parent?.orderId;
        }
      }
      if (!matchedAncestor) {
        throw new Error("无权向该任务追加主动指引：只有用户或上级指挥官可以补充");
      }
      commitActor = { kind: "system", causeId: actionId };
      by = endpoint.kind === "commander"
        ? { kind: "commander", id: endpoint.nodeUid, orderId: matchedAncestor.id }
        : { kind: "assistant", id: endpoint.threadId, orderId: matchedAncestor.id };
      mailFrom = endpoint;
    }

    if (idempKey) {
      const priorReceipt = store.lookup(commitActor, actionId);
      if (priorReceipt) {
        const replay = batch(domain, actionId, requestHash, edit(target));
        const receipt = store.commit(commitActor, replay);
        const existingReq = (target.order.requirements ?? []).at(-1) ?? {
          kind: "requirement" as const,
          id: `req_${sha256Hex(canonicalJson(["order_amend", orderId, idempKey])).slice(0, 24)}`,
          text: trimmedNote,
        };
        return {
          orderId,
          revision: receipt.revision,
          seq: s.receipts.size,
          requirement: structuredClone(existingReq),
          woken: false,
          receipt,
        };
      }
    }

    if (input.expectedRevision !== undefined && target.order.revision !== input.expectedRevision) {
      throw new Error(`任务 ${orderId} 修订冲突，请刷新后再操作`);
    }
    if (["accepted", "cancelled", "superseded"].includes(target.order.status)) {
      throw new Error(`任务 ${orderId} 已结束，不能追加主动指引`);
    }
    if (!["issued", "running"].includes(target.order.status)) {
      throw new Error(`任务 ${orderId} 当前状态 ${target.order.status} 不能追加主动指引，请先验收或驳回`);
    }

    const requirementId = "req_" + sha256Hex(canonicalJson([
      "order_amend",
      orderId,
      idempKey ?? `${target.order.revision}:${at}:${trimmedNote}`,
    ])).slice(0, 24);
    const requirement: G.Requirement = {
      kind: "requirement",
      id: requirementId,
      text: trimmedNote,
    };

    const next = edit(target);
    next.order.requirements = [...(next.order.requirements ?? []), requirement];
    next.idleTurns = 0;
    if (next.order.hold === "waiting") {
      delete next.order.hold;
      delete next.wait;
    }
    const woken = next.order.hold === undefined;

    const c = batch(domain, actionId, requestHash, next) as ChangeWithTakeovers;
    c.op = "order_amend";
    c.orderAmendment = { orderId, requirement, note: trimmedNote, by, at };
    c.controlNote = `amendOrder ${trimmedNote.slice(0, 120)}`;
    c.receipt.ref = requirementId;
    const envelopeId = `${actionId}/message`;
    c.outgoing.push({
      id: envelopeId,
      from: mailFrom,
      to: next.order.assignee,
      orderId: next.order.id,
      attempt: next.order.attempt,
      ...(next.order.parent
        ? { parentOrderId: next.order.parent.orderId, planStepId: next.order.parent.stepId }
        : {}),
      idempotencyKey: envelopeId,
      payload: requirement,
    });

    const receipt = store.commit(commitActor, c);

    // Auto-append amendment to the mission's authoritative `constraints.md`.
    const rootId = rootOrderIdFor(s.orders, orderId);
    const label = by.kind === "user"
      ? `amendOrder:${orderId} / user`
      : `amendOrder:${orderId} / ${by.kind}:${by.id}`;
    recordConstraintSafe({
      rootOrderId: rootId,
      sourceLabel: label,
      text: trimmedNote,
      entryId: `amend:${requirementId}`,
    });

    const seq = store.snapshot().receipts.size;
    try {
      workspace.onGovernanceChanged?.({
        rootGraphId: domain.rootGraphId,
        branchId: domain.branchId,
        seq,
        orderId: next.order.id,
        revision: next.order.revision,
        wokenOrderIds: woken ? [next.order.id] : [],
      });
    } catch {
      /* 通知失败不撤回已持久化事务 */
    }
    return {
      orderId: next.order.id,
      revision: next.order.revision,
      seq,
      requirement: structuredClone(requirement),
      woken,
      receipt,
    };
  }

  return {
    postBoardMessage,
    amendOrder,
  };
}
